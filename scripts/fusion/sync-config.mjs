// Sync the versioned runtime intent (config/runtime.config.json) into the live runtime config.
//
// Contract (see config/README.md):
//   1. This script writes ONLY ${STATE_DIR}/openclaw.json. It never opens, moves or deletes
//      state/, channel/, agents/, workspace/, media/ or any database or session file, so it
//      cannot overwrite memory, reminders or chat history.
//   2. The canonical file declares which top-level keys the REPOSITORY fully owns via `_managed`.
//      Managed keys are replaced wholesale, so removing a plugin entry, a model provider or a tool
//      from the repo actually removes it from the runtime. Keys NOT listed as managed are treated
//      as host-maintained and are preserved untouched.
//
//      This split exists because "preserve every runtime-only key" silently made deletions
//      impossible: a key deleted from the repo lived on forever in the runtime, and --check still
//      reported success. Preserving is only correct for fields the host itself maintains.
//   3. Every --apply preserves one private preimage under the unified backup root.
//   4. --check exits non-zero when the runtime has drifted from the repo, including when a managed
//      key exists in the runtime but was deleted from the repo.
//
// Usage:
//   node scripts/fusion/sync-config.mjs            # check only (default)
//   node scripts/fusion/sync-config.mjs --diff     # show per-key differences
//   node scripts/fusion/sync-config.mjs --apply    # write the repo intent into the runtime
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import { STATE_DIR, REPO_ROOT } from './lib/runtime-paths.mjs';
import {loadExperimentalPlugins, mergeExperimentalPlugins} from './lib/experimental-plugins.mjs';
import {compileAccessConfig} from '../../chatbot/packages/access-control/config.js';
import {mergeRuntimeIntent} from '../../chatbot/packages/host-control/runtime-intent.js';
import {diffRoutingAgainstRuntime} from './lib/model-routing.mjs';
export {mergeRuntimeIntent};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => JSON.stringify(v);

/** Deep-compare, collecting differences in both directions under `managed` subtrees. */
function compare(canonical, live, base, managed, twoWay) {
  const changed = [];
  const onlyRuntime = [];
  for (const [k, cv] of Object.entries(canonical)) {
    const p = base ? `${base}.${k}` : k;
    if (!(k in live)) {
      changed.push({ path: p, kind: 'missing', want: cv });
      continue;
    }
    const lv = live[k];
    if (isObj(cv) && isObj(lv)) {
      const sub = compare(cv, lv, p, managed, twoWay);
      changed.push(...sub.changed);
      onlyRuntime.push(...sub.onlyRuntime);
    } else if (JSON.stringify(cv) !== JSON.stringify(lv)) {
      changed.push({ path: p, kind: 'differs', want: cv, got: lv });
    }
  }
  for (const k of Object.keys(live)) {
    if (k in canonical) continue;
    const p = base ? `${base}.${k}` : k;
    // Inside a managed subtree an extra runtime key is drift the repo wants removed.
    if (twoWay) changed.push({ path: p, kind: 'extra', got: live[k] });
    else onlyRuntime.push(p);
  }
  return { changed, onlyRuntime };
}

/** Explicit deployment deferral for a plugin being developed in parallel.
 * Only an existing, still-enabled plugin entry may keep its complete live
 * subtree. Inclusion/path changes cannot be hidden by this option. The normal
 * check still compares full repository intent and will report any deferral.
 */
function deferPluginEntries(canonical, live, ids) {
  const result = structuredClone(canonical);
  for (const id of ids) {
    if (!/^[a-z][a-z0-9-]+$/.test(id) || !canonical.plugins?.entries?.[id] || !live.plugins?.entries?.[id]) throw Error(`Cannot defer unknown plugin: ${id}`);
    const included = cfg => cfg.plugins.allow?.includes(id) === true;
    const locations = cfg => (cfg.plugins.load?.paths ?? []).filter(p => p.endsWith('/' + id)).sort();
    if (!included(canonical) || !included(live)
      || canonical.plugins.entries[id].enabled !== true || live.plugins.entries[id].enabled !== true
      || JSON.stringify(locations(canonical)) !== JSON.stringify(locations(live))) throw Error(`Cannot defer plugin activation/path changes: ${id}`);
    result.plugins.entries[id] = structuredClone(live.plugins.entries[id]);
  }
  return result;
}

/** Detect keys that live only in the runtime, splitting them into drift vs host-maintained. */
function detectDeletions(canonical, live, managed, changed) {
  const deletions = [];
  for (const key of managed) {
    if (!(key in canonical)) {
      // The whole managed block was deleted from the repository.
      if (key in live) deletions.push({ path: key, kind: 'extra', got: live[key] });
      continue;
    }
    if (!isObj(canonical[key]) || !isObj(live[key])) continue;
    const sub = compare(canonical[key], live[key], key, managed, true);
    for (const c of sub.changed) {
      if (c.kind === 'extra' && !changed.some((x) => x.path === c.path)) deletions.push(c);
    }
  }
  return deletions;
}

// --- self test ------------------------------------------------------------------------
// Regression coverage for the deletion semantics. Runs against in-memory objects only; it never
// reads or writes the live config. Invoked with --selftest.
function selftest() {
  const cases = [
    {
      name: 'whole managed block deleted from repo',
      canonical: { _managed: ['tools'], agents: { a: 1 } },
      live: { tools: { deny: ['exec'] }, agents: { a: 1 } },
      expectChanged: 0,
      expectDeleted: ['tools']
    },
    {
      name: 'subkey deleted inside a managed block',
      canonical: { _managed: ['tools'], tools: { deny: ['exec'] } },
      live: { tools: { deny: ['exec'], web: {} } },
      expectChanged: 0,
      expectDeleted: ['tools.web']
    },
    {
      name: 'managed block differs',
      canonical: { _managed: ['tools'], tools: { deny: ['exec'] } },
      live: { tools: { deny: [] } },
      expectChanged: 1,
      expectDeleted: []
    },
    {
      name: 'in sync',
      canonical: { _managed: ['tools'], tools: { web: {} } },
      live: { tools: { web: {} } },
      expectChanged: 0,
      expectDeleted: []
    }
  ];
  let bad = 0;
  for (const c of cases) {
    const managed = new Set(c.canonical._managed);
    const canonical = structuredClone(c.canonical);
    delete canonical._managed;
    const { changed } = compare(canonical, c.live, '', managed, false);
    const deletions = detectDeletions(canonical, c.live, managed, changed);
    const gotDeleted = deletions.map((d) => d.path).sort();
    const wantDeleted = [...c.expectDeleted].sort();
    const merged = mergeRuntimeIntent({...canonical, _managed: [...managed]}, c.live);
    const removedInMerge = JSON.stringify(merged) !== JSON.stringify(c.live);
    const ok =
      changed.length === c.expectChanged &&
      JSON.stringify(gotDeleted) === JSON.stringify(wantDeleted) &&
      (c.expectDeleted.length === 0 || removedInMerge);
    if (!ok) bad++;
    console.log(
      `  ${ok ? 'PASS' : 'FAIL'}  ${c.name}  (changed=${changed.length} want=${c.expectChanged}, deleted=[${gotDeleted}] want=[${wantDeleted}])`
    );
  }
  // A host-maintained key must survive a merge untouched.
  const managed = new Set(['tools']);
  const merged = mergeRuntimeIntent({_managed: [...managed], tools: {web: {}}}, {tools: {web: {}}, hostCache: {seen: 1}});
  const hostKept = JSON.stringify(merged.hostCache) === JSON.stringify({ seen: 1 });
  if (!hostKept) bad++;
  console.log(`  ${hostKept ? 'PASS' : 'FAIL'}  host-maintained key preserved`);
  const pluginConfig = {plugins: {allow: ['sample'], load: {paths: ['/repo/sample']}, entries: {sample: {enabled: true, config: {revision: 1}}}}};
  const desired = structuredClone(pluginConfig); desired.plugins.entries.sample.config.revision = 2;
  const deferred = deferPluginEntries(desired, pluginConfig, ['sample']);
  const deferKept = deferred.plugins.entries.sample.config.revision === 1 && desired.plugins.entries.sample.config.revision === 2;
  if (!deferKept) bad++;
  console.log(`  ${deferKept ? 'PASS' : 'FAIL'}  explicit plugin deferral keeps live entry without modifying intent`);
  for (const variant of ['unknown', 'disabled', 'path', 'unlisted']) {
    const cfg = structuredClone(desired), fixtureLive = structuredClone(pluginConfig); let rejected = false;
    if (variant === 'disabled') cfg.plugins.entries.sample.enabled = false;
    if (variant === 'path') cfg.plugins.load.paths = ['/new/sample'];
    if (variant === 'unlisted') { cfg.plugins.allow = []; fixtureLive.plugins.allow = []; }
    try { deferPluginEntries(cfg, fixtureLive, [variant === 'unknown' ? 'missing' : 'sample']); } catch { rejected = true; }
    if (!rejected) bad++;
    console.log(`  ${rejected ? 'PASS' : 'FAIL'}  plugin deferral rejects ${variant}`);
  }
  console.log(bad ? `\nselftest FAILED (${bad})` : '\nselftest passed');
  return bad ? 1 : 0;
}

// The CLI always uses canonical roots. The isolated acceptance host uses the
// same sync and rollback code with disposable roots and credentials.
export function syncConfig({repoRoot, stateRoot, rollbackRoot, args = [], log = console}) {
  const CANONICAL = path.join(repoRoot, 'config/runtime.config.json');
  const LIVE = path.join(stateRoot, 'openclaw.json');

  const argv = new Set(args);
  const APPLY = argv.has('--apply');
  const DIFF = argv.has('--diff') || APPLY;
  const deferredPlugins = args.filter(value => value.startsWith('--defer-plugin='))
    .map(value => value.slice('--defer-plugin='.length));
  if (deferredPlugins.length && !APPLY && !argv.has('--diff')) throw Error('--defer-plugin requires --apply or --diff; normal --check always checks full intent');

  if (!fs.existsSync(CANONICAL)) throw new Error(`Missing canonical config: ${CANONICAL}`);
  if (!fs.existsSync(LIVE)) throw new Error(`Missing runtime config: ${LIVE} (is the fusion runtime initialised?)`);

  const rawIntent = JSON.parse(fs.readFileSync(CANONICAL, 'utf8'));
  const routingFile = path.join(repoRoot, 'config/model-routing.json');
  if (fs.existsSync(routingFile)) {
    const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
    const check = diffRoutingAgainstRuntime(rawIntent, routing);
    if (!check.aligned) {
      log.error(`config/model-routing.json differs from config/runtime.config.json (${check.diffs.length} section(s)): ${check.diffs.map(d => d.path).join(', ')}`);
      log.error('Run `node scripts/fusion/sync-routing.mjs --diff` then `--apply` first.');
      return 1;
    }
  }

  const compiled = compileAccessConfig(rawIntent,
    JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/access-control.json'), 'utf8')));
  const hostPaths = compiled.plugins?.entries?.['kurumi-host-control']?.config?.hostPaths;
  const experimental = loadExperimentalPlugins(stateRoot, hostPaths);
  const rawCanonical = mergeExperimentalPlugins(compiled, experimental);
  if (DIFF) for (const [id, plugin] of Object.entries(experimental.plugins)) {
    log.log(`  EXPERIMENTAL-PLUGIN  ${id} (${plugin.enabled ? 'enabled' : 'disabled'}) path=${plugin.path}`);
  }
  const managedList = rawCanonical._managed;
  if (!Array.isArray(managedList) || !managedList.length) {
    throw new Error(`${CANONICAL} must declare "_managed": [<top-level keys the repository owns>]`);
  }
  const managed = new Set(managedList);
  const intent = structuredClone(rawCanonical);
  delete intent._managed;

  // Report unmanaged keys actually present so the split stays visible rather than implicit.
  const live = JSON.parse(fs.readFileSync(LIVE, 'utf8'));
  const canonical = deferPluginEntries(intent, live, deferredPlugins);
  for (const id of deferredPlugins) log.log(`  DEFERRED plugins.entries.${id}: keep complete live entry; normal --check still compares full repo intent`);
  if(live.channels?.['kurumi-qq']?.ownerId && live.channels['kurumi-qq'].ownerId!==canonical.channels['kurumi-qq'].ownerId)throw Error('owner_change_requires_explicit_data_migration');
  const hostMaintained = Object.keys(live).filter((k) => !managed.has(k));

  const { changed, onlyRuntime } = compare(canonical, live, '', managed, false);
  // Managed keys use two-way comparison so deletions inside a managed subtree are detected, and a
  // whole managed block missing from the repository is treated as a deletion too.
  const deletions = detectDeletions(canonical, live, managed, changed);

  if (DIFF) {
    for (const c of changed) {
      log.log(`  ${c.kind.toUpperCase().padEnd(8)} ${c.path}`);
      log.log(`            repo    : ${show(c.want)}`);
      if (c.kind === 'differs') log.log(`            runtime : ${show(c.got)}`);
    }
    for (const c of deletions) {
      log.log(`  DELETED  ${c.path}`);
      log.log(`            runtime : ${show(c.got)}   (removed from repo -> --apply removes it)`);
    }
    for (const p of onlyRuntime.filter(p => !deletions.some(d => p === d.path || p.startsWith(d.path + '.'))))
      log.log(`  RUNTIME-ONLY ${p}  (preserved)`);
    log.log(`\n  repo-managed top-level keys : ${[...managed].join(', ')}`);
    log.log(`  host-maintained keys kept   : ${hostMaintained.length ? hostMaintained.join(', ') : '(none)'}`);
  }

  if (!changed.length && !deletions.length) {
    log.log(deferredPlugins.length
      ? `deployment subset in sync; ${deferredPlugins.join(', ')} deferred; normal --check still required for full intent`
      : `config in sync with ${CANONICAL} (${managed.size} managed key(s), ${hostMaintained.length} host-maintained kept)`);
    return 0;
  }

  if (!APPLY) {
    log.error(`\nconfig DRIFT: ${changed.length} changed, ${deletions.length} deleted-in-repo key(s)`);
    log.error('Run with --diff to inspect, or --apply to write the repo intent into the runtime.');
    return 1;
  }

  fs.mkdirSync(rollbackRoot, {recursive:true,mode:0o700});
  const backup = path.join(rollbackRoot, 'openclaw.before.json');
  fs.copyFileSync(LIVE, backup);
  fs.chmodSync(backup, 0o600);
  const temporary = `${LIVE}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(mergeRuntimeIntent({...canonical, _managed: [...managed]}, live), null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, LIVE);
  } finally { fs.rmSync(temporary, {force:true}); }
  log.log(`applied: ${changed.length} changed, ${deletions.length} removed`);
  log.log(`  backup          : ${backup}`);
  log.log(`  managed keys    : ${managed.size} replaced from repo${deferredPlugins.length ? '; explicitly deferred plugin entries kept from live' : ''}`);
  log.log(`  host-maintained : ${hostMaintained.length} key(s) kept as-is`);
  log.log('  state untouched : state/, channel/, agents/, workspace/, media/ were not opened');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  process.exitCode = args.includes('--selftest') ? selftest() : syncConfig({
    repoRoot: REPO_ROOT,
    stateRoot: STATE_DIR,
    rollbackRoot: '/home/afrangry/kurumi-backups/.working/config-sync',
    args,
  });
}
