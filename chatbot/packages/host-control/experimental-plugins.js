// Operator-managed experimental plugin slot; shared by sync, admission and L2 administration.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {assertHostRedline} from '../host-paths/index.js';

export const pluginIdPattern = /^[a-z][a-z0-9-]{1,63}$/u;
const fail = code => { throw Object.assign(Error(code), {code}); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
export const emptyExperimentalPlugins = () => ({version: 1, plugins: {}});

export function atomicWrite(file, content) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, {mode: 0o600, flag: 'wx'});
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, {force: true}); }
}

export function validateExperimentalPluginPath(directory, {stateRoot, homeDir = os.homedir(), t3Roots = [], id} = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory === '/' || path.resolve(directory) !== directory) fail('invalid_experimental_plugin_path');
  assertHostRedline(directory, {stateRoot, homeDir, t3Roots});
  if (!fs.statSync(directory).isDirectory()) fail('invalid_experimental_plugin_path');
  const manifestPath = path.join(directory, 'openclaw.plugin.json');
  assertHostRedline(manifestPath, {stateRoot, homeDir, t3Roots});
  const stat = fs.statSync(manifestPath);
  if (!stat.isFile() || stat.size === 0 || stat.size > 1024 * 1024) fail('invalid_experimental_plugin_manifest');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!object(manifest) || typeof manifest.id !== 'string' || !pluginIdPattern.test(manifest.id)
    || (id && manifest.id !== id)) fail('invalid_experimental_plugin_manifest');
  return manifest;
}

export function validateExperimentalPlugins(spec, options = {}) {
  if (!only(spec, ['version', 'plugins']) || spec.version !== 1 || !object(spec.plugins)
    || Object.keys(spec.plugins).length > 64) fail('invalid_experimental_plugins');
  for (const [id, plugin] of Object.entries(spec.plugins)) {
    if (!pluginIdPattern.test(id) || !only(plugin, ['path', 'enabled', 'config', 'tools', 'allowUnlistedTools', 'addedAt'])
      || typeof plugin.enabled !== 'boolean' || (plugin.config !== undefined && !object(plugin.config))
      || (plugin.allowUnlistedTools !== undefined && typeof plugin.allowUnlistedTools !== 'boolean')
      || typeof plugin.addedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/u.test(plugin.addedAt) || !Number.isFinite(Date.parse(plugin.addedAt))
      || (plugin.tools !== undefined && (!Array.isArray(plugin.tools) || plugin.tools.length > 256
        || new Set(plugin.tools).size !== plugin.tools.length
        || plugin.tools.some(name => typeof name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u.test(name))))) fail('invalid_experimental_plugins');
    validateExperimentalPluginPath(plugin.path, {...options, id});
  }
  return structuredClone(spec);
}

export function loadExperimentalPlugins(stateRoot, options = {}) {
  const file = path.join(stateRoot, 'experimental-plugins.json');
  if (!fs.lstatSync(file, {throwIfNoEntry: false})) return emptyExperimentalPlugins();
  if (fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile()) fail('invalid_experimental_plugins_file');
  return validateExperimentalPlugins(JSON.parse(fs.readFileSync(file, 'utf8')), {...options, stateRoot});
}

export function saveExperimentalPlugins(stateRoot, spec, options = {}) {
  const validated = validateExperimentalPlugins(spec, {...options, stateRoot});
  atomicWrite(path.join(stateRoot, 'experimental-plugins.json'), JSON.stringify(validated, null, 2) + '\n');
  return validated;
}

export function mergeExperimentalPlugins(canonicalConfig, spec) {
  const config = structuredClone(canonicalConfig);
  const ids = new Set([...(config.plugins?.allow ?? []), ...Object.keys(config.plugins?.entries ?? {})]);
  for (const [id, plugin] of Object.entries(spec.plugins)) {
    if (ids.has(id)) fail('experimental_plugin_collision');
    config.plugins.allow.push(id);
    config.plugins.load ??= {paths: []};
    config.plugins.load.paths ??= [];
    config.plugins.load.paths.push(plugin.path);
    config.plugins.entries[id] = {enabled: plugin.enabled, ...(plugin.config !== undefined ? {config: structuredClone(plugin.config)} : {})};
    // Optional plugin tools need explicit catalog grants even with the full profile.
    // Only main receives these grants; the trusted policy still checks every invocation.
    if (plugin.enabled && config.agents?.entries?.main) {
      const tools = config.agents.entries.main.tools;
      tools.alsoAllow = [...new Set([...(tools.alsoAllow ?? []), ...(plugin.tools ?? []),
        ...(plugin.allowUnlistedTools ? [id] : [])])];
    }
  }
  return config;
}
