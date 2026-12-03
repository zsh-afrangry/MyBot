import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {compileAccessConfig} from '../../packages/access-control/config.js';
import {atomicWrite, loadExperimentalPlugins, mergeExperimentalPlugins, pluginIdPattern,
  saveExperimentalPlugins, validateExperimentalPluginPath, validateExperimentalPlugins} from '../../packages/host-control/experimental-plugins.js';
import {mergeRuntimeIntent} from '../../packages/host-control/runtime-intent.js';
import {fail, sha256} from './policy.js';

export const DEFAULT_REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/u, '');
const text = file => fs.readFileSync(file, 'utf8');
const optionalText = file => fs.lstatSync(file, {throwIfNoEntry: false}) ? text(file) : null;
const digest = file => sha256(text(file));

function builtinIds() {
  const directory = path.join(path.dirname(fileURLToPath(import.meta.resolve('openclaw'))), 'extensions');
  return new Set(fs.readdirSync(directory).flatMap(name => {
    const manifest = path.join(directory, name, 'openclaw.plugin.json');
    return fs.existsSync(manifest) ? [JSON.parse(text(manifest)).id] : [];
  }));
}

export function createPluginManager({stateRoot, repoRoot = DEFAULT_REPO_ROOT, applyPlugin} = {}) {
  const livePath = path.join(stateRoot, 'openclaw.json'), registryPath = path.join(stateRoot, 'experimental-plugins.json');
  const intentPath = path.join(repoRoot, 'config/runtime.config.json');
  const policyPath = path.join(repoRoot, 'config/access-control.json');
  const directory = path.join(stateRoot, 'state/host-admin');
  const lockPath = path.join(directory, 'plugin-apply.lock');
  const lastGoodPath = path.join(stateRoot, 'last-known-good.json');
  const intent = () => compileAccessConfig(JSON.parse(text(intentPath)), JSON.parse(text(policyPath)));
  const paths = cfg => ({...cfg.plugins?.entries?.['kurumi-host-control']?.config?.hostPaths, stateRoot});

  const resolve = args => {
    if (!['enable', 'disable', 'remove'].includes(args.operation) || !pluginIdPattern.test(args.pluginId ?? '')) fail('invalid_host_admin_plugin');
    const canonical = intent();
    if (canonical.plugins.allow.includes(args.pluginId) || Object.hasOwn(canonical.plugins.entries, args.pluginId)
      || builtinIds().has(args.pluginId)) fail('experimental_plugin_collision');
    const registry = loadExperimentalPlugins(stateRoot, paths(canonical));
    const current = registry.plugins[args.pluginId];
    if (args.operation !== 'enable' && !current) fail('experimental_plugin_not_found');
    if (args.operation !== 'enable' && ['pluginPath', 'pluginConfig', 'tools', 'allowUnlistedTools'].some(key => args[key] !== undefined)) fail('invalid_host_admin_plugin');
    const pluginPath = args.operation === 'enable' ? args.pluginPath : current.path;
    validateExperimentalPluginPath(pluginPath, {...paths(canonical), id: args.pluginId});
    // Repository extensions are managed only by repository intent, regardless of their ID.
    const resolved = fs.realpathSync(pluginPath);
    const repoPlugins = path.join(repoRoot, 'chatbot/plugins');
    if (resolved === repoPlugins || resolved.startsWith(repoPlugins + path.sep)) fail('experimental_plugin_collision');
    const action = {id: 'dynamic:plugin.manage', template: 'plugin.manage', operation: args.operation, pluginId: args.pluginId,
      ...(args.operation === 'enable' ? {pluginPath} : {}), ...(args.pluginConfig !== undefined ? {pluginConfig: args.pluginConfig} : {}),
      ...(args.tools !== undefined ? {tools: args.tools} : {}), ...(args.allowUnlistedTools !== undefined ? {allowUnlistedTools: args.allowUnlistedTools} : {}),
      target: args.pluginId, label: `${args.operation} 插件 ${args.pluginId}`,
      impact: '将重启助手；启动失败时自动恢复配置并重启。实验插件在助手宿主中执行代码。', leaseEligible: false};
    const next = structuredClone(registry);
    if (action.operation === 'remove') delete next.plugins[action.pluginId];
    else next.plugins[action.pluginId] = {...(current ?? {}), path: pluginPath, enabled: action.operation === 'enable',
      ...(args.pluginConfig !== undefined ? {config: args.pluginConfig} : {}),
      ...(args.tools !== undefined ? {tools: args.tools} : {}),
      ...(args.allowUnlistedTools !== undefined ? {allowUnlistedTools: args.allowUnlistedTools} : {}),
      addedAt: current?.addedAt ?? new Date().toISOString()};
    // Run the same schema and manifest checks as sync before proposing any state change.
    validateExperimentalPlugins(next, paths(canonical));
    mergeExperimentalPlugins(canonical, next);
    return {action, canonical, next, pluginPath};
  };

  async function schedule(options) {
    if (applyPlugin) return applyPlugin(options);
    // A separate user unit survives the Gateway service's control-group termination.
    const child = spawn('/usr/bin/systemd-run', ['--user', '--collect', '--quiet',
      `--unit=kurumi-plugin-apply-${options.proposalId}`, '--property=Type=exec', '--',
      process.execPath, path.join(DEFAULT_REPO_ROOT, 'chatbot/scripts/plugin-apply.mjs'), JSON.stringify(options)],
    {stdio: 'ignore', cwd: repoRoot});
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(Error('plugin_supervisor_start_failed')));
    });
    return {ok: true, status: 'scheduled'};
  }

  return {
    resolve: args => resolve(args).action,
    async inspect(action) {
      const {pluginPath} = resolve(action);
      return {available: true, summary: `实验插件 ${action.pluginId}`,
        configDigest: digest(livePath), intentDigest: digest(intentPath), accessDigest: digest(policyPath),
        registryDigest: sha256(optionalText(registryPath) ?? ''),
        manifestDigest: digest(path.join(pluginPath, 'openclaw.plugin.json'))};
    },
    async apply(action, cfg, proposalId) {
      const {canonical, next} = resolve(action);
      fs.mkdirSync(directory, {recursive: true, mode: 0o700});
      if (fs.realpathSync(directory) !== directory) fail('host_admin_state_path_invalid');
      const snapshot = {version: 1, proposalId, openclaw: text(livePath), experimentalPlugins: optionalText(registryPath)};
      fs.writeFileSync(lockPath, proposalId, {mode: 0o600, flag: 'wx'});
      try {
        atomicWrite(lastGoodPath, JSON.stringify(snapshot) + '\n');
        saveExperimentalPlugins(stateRoot, next, paths(canonical));
        atomicWrite(livePath, JSON.stringify(mergeRuntimeIntent(mergeExperimentalPlugins(canonical, next), JSON.parse(snapshot.openclaw)), null, 2) + '\n');
        const result = await schedule({stateRoot, repoRoot, lastGoodPath, serviceUnit: 'kurumi-fusion.service', timeoutMs: cfg.rollbackTimeoutMs, proposalId});
        if (result.status !== 'scheduled') fs.rmSync(lockPath, {force: true});
        return result;
      } catch (error) {
        // Preparation or supervisor launch failed: put both preimages back before reporting failure.
        atomicWrite(livePath, snapshot.openclaw);
        if (snapshot.experimentalPlugins === null) fs.rmSync(registryPath, {force: true});
        else atomicWrite(registryPath, snapshot.experimentalPlugins);
        atomicWrite(path.join(directory, 'last-plugin-apply.json'), JSON.stringify({proposalId, status: 'rolled_back', reason: 'plugin_apply_launch_failed'}) + '\n');
        fs.rmSync(lockPath, {force: true});
        throw error;
      }
    },
    result(proposalId) {
      const file = path.join(directory, 'last-plugin-apply.json');
      const result = fs.existsSync(file) ? JSON.parse(text(file)) : null;
      return result?.proposalId === proposalId ? result : null;
    },
  };
}
