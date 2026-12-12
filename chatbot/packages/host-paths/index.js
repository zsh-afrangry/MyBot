import fs from 'node:fs';
import path from 'node:path';

export class HostPathError extends Error {
  constructor(code) {
    super(code);
    this.name = 'HostPathError';
    this.code = code;
  }
}

export function failPath(code) { throw new HostPathError(code); }

export const SYSTEM_REDLINE_PATHS = Object.freeze([
  '/boot', '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d',
  '/proc', '/sys', '/dev', '/root',
]);

// A trailing * protects both existing and future entries with that prefix.
export const HOME_REDLINE_ENTRIES = Object.freeze([
  '.openclaw-fusion', '.openclaw', 'kurumi-backups', 'snowluma',
  '.ssh', '.gnupg', '.pki', '.aws', '.kube',
  '.config/knowledgemap', '.config/gh', '.config/git', '.config/QQ',
  '.config/google-chrome*', '.config/chromium', '.config/microsoft-edge*',
  '.config/opera*', '.config/vivaldi*',
  '.config/clash', '.config/clash-verge', '.config/io.github.clash-verge-rev.clash-verge-rev',
  '.local/share/keyrings', '.local/share/kurumi-*', '.local/share/dsh-*',
  '.local/share/knowledgemap', '.local/share/opencode',
  '.xwechat', '.arkcli', '.claude*', '.copilot', '.gemini', '.opencode', '.cc-switch',
  '.ollama', '.vscode-server', '.antigravity-ide*', '.codex', '.dsh',
  '.netrc', '.npmrc', '.pypirc', '.bash_history', '.mysql_history', '.Xauthority',
  'kurumi-whitelist-acceptance',
]);

const SECRET_NAMES = new Set([
  'credentials.env', 'runtime-env.json', 'paper-credentials.json', 'assistant-token', 'http-token', 'ws-token',
  '.netrc', '.npmrc', '.pypirc', '.bash_history', '.mysql_history', '.xauthority',
]);
export function isRedlineFilename(filePath) {
  const base = path.basename(filePath);
  return (/^\.env/iu.test(base) && !/^\.env\.(?:example|sample|template)$/iu.test(base))
    || /^(?:id_.*|authorized_keys|known_hosts)$/iu.test(base)
    || SECRET_NAMES.has(base.toLowerCase())
    || /\.(?:pem|p12|pfx|jks|keystore|kdbx)$/iu.test(base);
}

const inside = (target, root) => target === root || target.startsWith(root === '/' ? '/' : root + path.sep);
const underRedline = (target, root) => root.endsWith('*') ? target.startsWith(root.slice(0, -1)) : inside(target, root);

function absolutePath(value, code = 'invalid_files_path') {
  if (typeof value !== 'string' || !value || value.length > 4096
    || /[\x00-\x1f\x7f-\x9f]/u.test(value) || !path.isAbsolute(value)) failPath(code);
  return path.resolve(value);
}

// Resolve each symlink target, including dangling links and existing ancestors
// of a new file. The check always sees the full destination, so an allowed
// workspace exception never opens its parent or a sibling in the state tree.
function inspectPath(rawPath, check = () => {}) {
  check(path.resolve(rawPath));
  let parts = rawPath.split(path.sep).filter(Boolean), links = 0;
  let cursor = path.parse(rawPath).root;
  while (parts.length) {
    const part = parts.shift();
    cursor = part === '..' ? path.dirname(cursor) : path.join(cursor, part);
    check(path.resolve(cursor, ...parts));
    const stat = fs.lstatSync(cursor, {throwIfNoEntry: false});
    if (!stat) return {canonicalPath: path.resolve(cursor, ...parts), exists: false, symlink: links > 0};
    if (stat.isSymbolicLink()) {
      if (++links > 40) failPath('files_symlink_not_allowed');
      const target = fs.readlinkSync(cursor);
      cursor = path.isAbsolute(target) ? path.parse(target).root : path.dirname(cursor);
      // Preserve .. until preceding symlinks have been resolved, as the kernel does.
      parts = [...target.split(path.sep).filter(Boolean), ...parts];
      check(path.resolve(cursor, ...parts));
    }
  }
  return {canonicalPath: cursor, exists: true, symlink: links > 0};
}

function configDirectory(value, verifyRoots) {
  const normalized = absolutePath(value, 'invalid_host_paths_config');
  if (normalized === '/') failPath('invalid_host_paths_config');
  if (verifyRoots) {
    const stat = fs.lstatSync(normalized, {throwIfNoEntry: false});
    if (!stat?.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(value) !== normalized) {
      failPath('invalid_host_paths_config');
    }
  }
  return normalized;
}

export function validateHostPathsConfig(raw, {stateRoot, verifyRoots = true} = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || Object.keys(raw).some(key => !['homeDir', 'defaultWorkspace', 't3Roots'].includes(key))
    || (raw.t3Roots !== undefined && (!Array.isArray(raw.t3Roots) || raw.t3Roots.length > 64))) {
    failPath('invalid_host_paths_config');
  }
  const homeDir = raw.homeDir === undefined ? undefined : configDirectory(raw.homeDir, verifyRoots);
  const defaultWorkspace = raw.defaultWorkspace === undefined ? undefined : configDirectory(raw.defaultWorkspace, verifyRoots);
  const t3Roots = [...new Set((raw.t3Roots ?? []).map(root => configDirectory(root, verifyRoots)))];
  if (defaultWorkspace && stateRoot) {
    const state = absolutePath(stateRoot, 'invalid_host_paths_config');
    if (inside(defaultWorkspace, state) || inside(inspectPath(defaultWorkspace).canonicalPath, inspectPath(state).canonicalPath)) {
      failPath('invalid_host_paths_config');
    }
  }
  return Object.freeze({homeDir, defaultWorkspace, t3Roots: Object.freeze(t3Roots)});
}

export function buildRedlineSet(cfg, stateRoot, {allowSubpaths = []} = {}) {
  // Subpath exceptions apply only in assertHostRedline; retain every root here.
  const roots = [...SYSTEM_REDLINE_PATHS, ...(cfg.t3Roots ?? [])];
  if (stateRoot) roots.push(absolutePath(stateRoot));
  if (cfg.homeDir) roots.push(...HOME_REDLINE_ENTRIES.map(entry => path.join(cfg.homeDir, entry)));
  const result = new Set();
  const add = root => {
    result.add(root);
    result.add(inspectPath(root).canonicalPath);
  };
  for (const root of roots) {
    const normalized = absolutePath(root);
    if (!normalized.endsWith('*')) { add(normalized); continue; }
    result.add(normalized);
    const parent = path.dirname(normalized), prefix = path.basename(normalized).slice(0, -1);
    // Keep the logical pattern even if no matching profile has been created.
    if (fs.lstatSync(parent, {throwIfNoEntry: false})) {
      for (const name of fs.readdirSync(parent)) if (name.startsWith(prefix)) add(path.join(parent, name));
    }
    result.add(path.join(inspectPath(parent).canonicalPath, path.basename(normalized)));
  }
  return [...result].sort();
}

function checkRedlines(target, redlineList, allowSubpaths = [], allowExactPaths = []) {
  if (allowExactPaths.includes(target)) return;
  if (target.split(path.sep).some(isRedlineFilename)
    || redlineList.some(root => underRedline(target, root) && !allowSubpaths.some(allowed =>
      allowed !== root && underRedline(allowed, root) && inside(target, allowed)))) failPath('files_redline_denied');
}

export function assertHostRedline(rawPath, {homeDir, stateRoot, t3Roots = [], allowSubpaths = [], allowExactPaths = [], redlineList} = {}) {
  absolutePath(rawPath);
  const redlines = redlineList ?? buildRedlineSet({homeDir, t3Roots}, stateRoot);
  const allowed = allowSubpaths.map(value => absolutePath(value));
  const exact = allowExactPaths.map(value => absolutePath(value));
  inspectPath(rawPath, target => checkRedlines(target, redlines, allowed, exact));
}

export function resolveSafeUserPath(rawPath, cfg, redlineList, {forWrite = false, allowRootItself = true} = {}) {
  const logical = absolutePath(rawPath);
  const roots = [cfg.homeDir, cfg.defaultWorkspace].filter(Boolean);
  const check = target => {
    checkRedlines(target, redlineList);
    if (!roots.some(root => inside(target, root))) failPath('files_path_outside_policy');
    if (!allowRootItself && roots.includes(target)) failPath('files_tier_root_protected');
  };
  const resolved = inspectPath(rawPath, check);
  if (forWrite && resolved.symlink) failPath('files_symlink_not_allowed');
  return {
    path: logical,
    canonicalPath: resolved.canonicalPath,
    exists: resolved.exists,
    lstat: resolved.exists ? fs.lstatSync(rawPath) : null,
  };
}

export function ensureWorkspaceSubdir(rawConfig, segments, {stateRoot, mode = 0o700} = {}) {
  if (!Array.isArray(segments)) failPath('invalid_files_path');
  const cfg = validateHostPathsConfig(rawConfig, {stateRoot});
  if (!cfg.defaultWorkspace) failPath('files_root_unavailable');
  const redlineList = buildRedlineSet(cfg, stateRoot);
  resolveSafeUserPath(cfg.defaultWorkspace, cfg, redlineList, {forWrite: true});
  let directory = cfg.defaultWorkspace;
  for (const segment of segments) {
    if (typeof segment !== 'string' || !segment || segment.startsWith('.') || /[/\\\x00-\x1f\x7f-\x9f]/u.test(segment)) {
      failPath('invalid_files_path');
    }
    directory = path.join(directory, segment);
    const checked = resolveSafeUserPath(directory, cfg, redlineList, {forWrite: true, allowRootItself: false});
    if (!checked.exists) fs.mkdirSync(directory, {mode});
    else if (!checked.lstat.isDirectory()) failPath('files_not_directory');
  }
  return {cfg, redlineList, directory};
}

export function resolveHostPathsConfig(runtimeConfig) {
  return runtimeConfig?.plugins?.entries?.['kurumi-host-control']?.config?.hostPaths;
}
