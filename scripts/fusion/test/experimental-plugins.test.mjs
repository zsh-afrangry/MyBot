// Disposable files and injected restart/health callbacks only; no services, sockets or paid APIs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {compileAccessConfig} from '../../../chatbot/packages/access-control/config.js';
import {loadExperimentalPlugins, mergeExperimentalPlugins, saveExperimentalPlugins, validateExperimentalPlugins} from '../lib/experimental-plugins.mjs';
import {syncConfig} from '../sync-config.mjs';
import {runPluginApply} from '../plugin-apply-runner.mjs';

const source = fileURLToPath(new URL('../../../', import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-experimental-test-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const repoRoot = path.join(root, 'repo'), stateRoot = path.join(root, 'state'), homeDir = path.join(root, 'home');
  const pluginPath = path.join(root, 'synthetic-plugin');
  for (const dir of [path.join(repoRoot, 'config'), stateRoot, homeDir, pluginPath]) fs.mkdirSync(dir, {recursive: true});
  const canonical = JSON.parse(fs.readFileSync(path.join(source, 'config/runtime.config.json')));
  canonical.plugins.entries['kurumi-host-control'].config.hostPaths = {homeDir};
  const access = JSON.parse(fs.readFileSync(path.join(source, 'config/access-control.json')));
  fs.writeFileSync(path.join(repoRoot, 'config/runtime.config.json'), JSON.stringify(canonical));
  fs.writeFileSync(path.join(repoRoot, 'config/access-control.json'), JSON.stringify(access));
  const compiled = compileAccessConfig(canonical, access); delete compiled._managed;
  fs.writeFileSync(path.join(stateRoot, 'openclaw.json'), JSON.stringify(compiled));
  fs.writeFileSync(path.join(pluginPath, 'openclaw.plugin.json'), '{"id":"synthetic-plugin","configSchema":{"type":"object"}}');
  const spec = {version: 1, plugins: {'synthetic-plugin': {path: pluginPath, enabled: true, config: {mode: 'synthetic'},
    tools: ['synthetic_read'], allowUnlistedTools: false, addedAt: '2026-12-03T00:00:00Z'}}};
  return {root, repoRoot, stateRoot, homeDir, pluginPath, canonical, spec};
}
const silent = {log() {}, error() {}};

test('registry round trips a valid manifest, config, exact tools and explicit wildcard admission', t => {
  const f = fixture(t);
  assert.deepEqual(loadExperimentalPlugins(f.stateRoot), {version: 1, plugins: {}});
  saveExperimentalPlugins(f.stateRoot, f.spec, {homeDir: f.homeDir});
  assert.deepEqual(loadExperimentalPlugins(f.stateRoot, {homeDir: f.homeDir}), f.spec);
  assert.equal(fs.statSync(path.join(f.stateRoot, 'experimental-plugins.json')).mode & 0o777, 0o600);
  const merged = mergeExperimentalPlugins(f.canonical, f.spec);
  assert(merged.plugins.allow.includes('synthetic-plugin'));
  assert(merged.plugins.load.paths.includes(f.pluginPath));
  assert.deepEqual(merged.plugins.entries['synthetic-plugin'], {enabled: true, config: {mode: 'synthetic'}});
  assert(merged.agents.entries.main.tools.alsoAllow.includes('synthetic_read'));
  assert.deepEqual(merged.agents.entries.researcher, f.canonical.agents.entries.researcher);
  assert(!f.canonical.plugins.allow.includes('synthetic-plugin'));
});

test('experimental optional-tool grants affect main only and disappear when disabled', t => {
  const f = fixture(t);
  f.canonical = compileAccessConfig(f.canonical,
    JSON.parse(fs.readFileSync(path.join(source, 'config/access-control.json'))));
  const otherAgents = Object.fromEntries(Object.entries(f.canonical.agents.entries).filter(([id]) => id !== 'main'));
  f.spec.plugins['synthetic-plugin'].allowUnlistedTools = true;
  const merged = mergeExperimentalPlugins(f.canonical, f.spec);
  assert(merged.agents.entries.main.tools.alsoAllow.includes('synthetic-plugin'));
  assert(merged.agents.entries.main.tools.alsoAllow.includes('synthetic_read'));
  for (const [id, agent] of Object.entries(otherAgents)) assert.deepEqual(merged.agents.entries[id], agent);
  f.spec.plugins['synthetic-plugin'].enabled = false;
  assert.deepEqual(mergeExperimentalPlugins(f.canonical, f.spec).agents, f.canonical.agents);
});

test('registry rejects malformed schema, invalid IDs, untyped tool authority and mismatched manifests', t => {
  const f = fixture(t);
  const variants = [null, {version: 2, plugins: {}}, {version: 1, plugins: []}, {...f.spec, extra: true}];
  for (const patch of [{enabled: 'true'}, {config: []}, {tools: 'all'}, {tools: ['okay', 'okay']},
    {tools: ['*']}, {allowUnlistedTools: 'yes'}, {addedAt: 'yesterday'}, {path: ''}, {path: f.pluginPath + '/..'}, {unknown: true}]) {
    variants.push({version: 1, plugins: {'synthetic-plugin': {...f.spec.plugins['synthetic-plugin'], ...patch}}});
  }
  variants.push({version: 1, plugins: {'../escape': f.spec.plugins['synthetic-plugin']}});
  for (const spec of variants) assert.throws(() => validateExperimentalPlugins(spec, {stateRoot: f.stateRoot, homeDir: f.homeDir}));
  fs.writeFileSync(path.join(f.pluginPath, 'openclaw.plugin.json'), '{"id":"different-id"}');
  assert.throws(() => validateExperimentalPlugins(f.spec), {code: 'invalid_experimental_plugin_manifest'});
  fs.writeFileSync(path.join(f.pluginPath, 'openclaw.plugin.json'), '');
  assert.throws(() => validateExperimentalPlugins(f.spec), {code: 'invalid_experimental_plugin_manifest'});
});

test('registry refuses redline paths and symlinks into secrets or state, including disabled entries', t => {
  const f = fixture(t);
  for (const dir of [path.join(f.homeDir, '.ssh'), path.join(f.homeDir, '.cc-switch'), path.join(f.stateRoot, 'plugin')]) {
    fs.mkdirSync(dir, {recursive: true}); fs.writeFileSync(path.join(dir, 'openclaw.plugin.json'), '{"id":"synthetic-plugin"}');
    for (const enabled of [true, false]) {
      const spec = structuredClone(f.spec); spec.plugins['synthetic-plugin'] = {...spec.plugins['synthetic-plugin'], path: dir, enabled};
      assert.throws(() => validateExperimentalPlugins(spec, f), {code: 'files_redline_denied'});
    }
  }
  const link = path.join(f.root, 'linked-plugin'); fs.symlinkSync(path.join(f.homeDir, '.ssh'), link);
  const spec = structuredClone(f.spec); spec.plugins['synthetic-plugin'].path = link;
  assert.throws(() => validateExperimentalPlugins(spec, f), {code: 'files_redline_denied'});
  fs.symlinkSync(path.join(f.root, 'missing'), path.join(f.stateRoot, 'experimental-plugins.json'));
  assert.throws(() => loadExperimentalPlugins(f.stateRoot), {code: 'invalid_experimental_plugins_file'});
});

test('canonical plugin IDs cannot be shadowed through either allow or entries', t => {
  const f = fixture(t);
  for (const id of ['browser', 'kurumi-host-control', 'skill-workshop']) {
    const spec = {version: 1, plugins: {[id]: {...f.spec.plugins['synthetic-plugin']}}};
    assert.throws(() => mergeExperimentalPlugins(f.canonical, spec), {code: 'experimental_plugin_collision'});
  }
});

test('sync --check, --diff and --apply preserve enabled and disabled experimental slots without retaining removed entries', t => {
  const f = fixture(t), roots = {...f, rollbackRoot: path.join(f.root, 'backup')};
  const logs = [], log = {log: text => logs.push(text), error: text => logs.push(text)};
  saveExperimentalPlugins(f.stateRoot, f.spec, f);
  const original = fs.readFileSync(path.join(f.stateRoot, 'openclaw.json'));
  assert.equal(syncConfig({...roots, args: ['--check'], log: silent}), 1);
  assert.equal(syncConfig({...roots, args: ['--diff'], log}), 1);
  assert(logs.some(line => line === `  EXPERIMENTAL-PLUGIN  synthetic-plugin (enabled) path=${f.pluginPath}`));
  assert.deepEqual(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json')), original);
  assert.equal(syncConfig({...roots, args: ['--apply'], log: silent}), 0);
  assert.deepEqual(fs.readFileSync(path.join(roots.rollbackRoot, 'openclaw.before.json')), original);
  assert.equal(syncConfig({...roots, args: ['--check'], log: silent}), 0);
  f.spec.plugins['synthetic-plugin'].enabled = false;
  saveExperimentalPlugins(f.stateRoot, f.spec, f);
  assert.equal(syncConfig({...roots, args: ['--apply'], log}), 0);
  assert(logs.some(line => line.includes('(disabled)')));
  let live = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json')));
  assert.equal(live.plugins.entries['synthetic-plugin'].enabled, false);
  assert(live.plugins.load.paths.includes(f.pluginPath));
  saveExperimentalPlugins(f.stateRoot, {version: 1, plugins: {}}, f);
  assert.equal(syncConfig({...roots, args: ['--apply'], log: silent}), 0);
  live = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json')));
  assert.equal(live.plugins.entries['synthetic-plugin'], undefined);
  assert(!live.plugins.load.paths.includes(f.pluginPath));
});

function snapshot(f, previousRegistry = '{"version":1, "plugins":{}}\n') {
  const previousConfig = '{ "plugins": {"allow":[],"entries":{}}, "gateway": {"port":12345} }\n';
  const lastGoodPath = path.join(f.stateRoot, 'last-known-good.json');
  fs.writeFileSync(lastGoodPath, JSON.stringify({version: 1, proposalId: 'synthetic-proposal', openclaw: previousConfig, experimentalPlugins: previousRegistry}));
  fs.writeFileSync(path.join(f.stateRoot, 'openclaw.json'), '{"plugins":{"entries":{"broken":{"enabled":true}}}}');
  fs.writeFileSync(path.join(f.stateRoot, 'experimental-plugins.json'), JSON.stringify(f.spec));
  return {lastGoodPath, previousConfig, previousRegistry};
}

test('a healthy apply commits without restoring or restarting twice', async t => {
  const f = fixture(t), s = snapshot(f); let restarts = 0;
  const before = fs.readFileSync(path.join(f.stateRoot, 'openclaw.json'));
  const result = await runPluginApply({...f, ...s, timeoutMs: 10, restartService: async () => { restarts++; }, waitForReady: async () => true,
    restoreFiles: () => assert.fail('must not restore a healthy candidate')});
  assert.deepEqual(result, {ok: true, status: 'committed'}); assert.equal(restarts, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json')), before);
  const receipt = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'state/host-admin/last-plugin-apply.json')));
  assert.equal(receipt.status, 'committed'); assert.equal(receipt.proposalId, 'synthetic-proposal');
});

for (const failure of ['false', 'exception', 'restart', 'hung']) test(`failed ${failure} health rolls back both files verbatim and verifies recovery`, async t => {
  const f = fixture(t), s = snapshot(f); let restarts = 0;
  const result = await runPluginApply({...f, ...s, timeoutMs: 10,
    restartService: async () => { restarts++; if (failure === 'restart' && restarts === 1) throw Error('synthetic restart failure'); },
    waitForReady: async () => {
      if (restarts > 1) return true;
      if (failure === 'exception') throw Error('synthetic health failure');
      if (failure === 'hung') return new Promise(() => {});
      return false;
    }});
  assert.equal(result.status, 'rolled_back'); assert.equal(result.ok, false); assert.equal(result.recovered, true); assert.equal(restarts, 2);
  assert.equal(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json'), 'utf8'), s.previousConfig);
  assert.equal(fs.readFileSync(path.join(f.stateRoot, 'experimental-plugins.json'), 'utf8'), s.previousRegistry);
  const receipt = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'state/host-admin/last-plugin-apply.json')));
  assert.equal(receipt.status, 'rolled_back'); assert(receipt.reason); assert.equal(receipt.recovered, true);
});

test('rollback preserves the absence of a registry and records failed recovery honestly', async t => {
  const f = fixture(t), s = snapshot(f, null);
  const result = await runPluginApply({...f, ...s, timeoutMs: 5, restartService: async () => {}, waitForReady: async () => false});
  assert.equal(result.status, 'rolled_back'); assert.equal(result.recovered, false); assert(result.recoveryReason);
  assert.equal(fs.existsSync(path.join(f.stateRoot, 'experimental-plugins.json')), false);
  assert.equal(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json'), 'utf8'), s.previousConfig);
});

test('invalid snapshot is rejected before any restart or live file mutation', async t => {
  const f = fixture(t), s = snapshot(f); let restarts = 0;
  fs.writeFileSync(s.lastGoodPath, '{"version":1,"openclaw":"not JSON","experimentalPlugins":null}');
  const before = fs.readFileSync(path.join(f.stateRoot, 'openclaw.json'));
  await assert.rejects(() => runPluginApply({...f, ...s, restartService: async () => { restarts++; }, waitForReady: async () => true}));
  assert.equal(restarts, 0); assert.deepEqual(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json')), before);
});
