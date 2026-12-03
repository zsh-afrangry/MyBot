// Offline host path policy and redline guards; synthetic directories only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  HostPathError, failPath, SYSTEM_REDLINE_PATHS, HOME_REDLINE_ENTRIES,
  isRedlineFilename, validateHostPathsConfig, buildRedlineSet, assertHostRedline,
  resolveSafeUserPath, ensureWorkspaceSubdir, resolveHostPathsConfig,
} from '../../packages/host-paths/index.js';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-host-paths-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const homeDir = path.join(root, 'home'), defaultWorkspace = path.join(homeDir, 'space');
  const stateRoot = path.join(homeDir, '.openclaw-fusion');
  for (const dir of [defaultWorkspace, stateRoot]) fs.mkdirSync(dir, {recursive: true});
  const raw = {homeDir, defaultWorkspace};
  const cfg = validateHostPathsConfig(raw, {stateRoot});
  return {root, homeDir, defaultWorkspace, stateRoot, raw, cfg, redlines: buildRedlineSet(cfg, stateRoot)};
}

test('host path errors retain their stable code', () => {
  const error = new HostPathError('files_redline_denied');
  assert.equal(error.code, 'files_redline_denied');
  assert.throws(() => failPath('files_not_found'), {name: 'HostPathError', code: 'files_not_found'});
});

test('configuration validates path types, limits, roots and normalized directories', t => {
  const f = fixture(t);
  const cfg = validateHostPathsConfig({...f.raw, homeDir: f.homeDir + '/./', t3Roots: [f.stateRoot, f.stateRoot]});
  assert.equal(cfg.homeDir, f.homeDir);
  assert.deepEqual(cfg.t3Roots, [f.stateRoot]);
  for (const raw of [null, [], 'bad', {extra: true}, {homeDir: '/'}, {homeDir: 'relative'},
    {homeDir: f.homeDir + '\n'}, {homeDir: '/' + 'a'.repeat(4096)}, {t3Roots: [123]},
    {t3Roots: 'bad'}, {t3Roots: Array(65).fill(f.homeDir)}, {homeDir: path.join(f.root, 'missing')}]) {
    assert.throws(() => validateHostPathsConfig(raw), {code: 'invalid_host_paths_config'});
  }
  const file = path.join(f.homeDir, 'file'); fs.writeFileSync(file, 'x');
  const alias = path.join(f.root, 'alias'); fs.symlinkSync(f.homeDir, alias);
  for (const raw of [{homeDir: file}, {homeDir: alias}, {defaultWorkspace: path.join(alias, 'space')},
    {defaultWorkspace: f.stateRoot}, {defaultWorkspace: path.join(f.stateRoot, 'missing')}, {t3Roots: [alias]}]) {
    assert.throws(() => validateHostPathsConfig(raw, {stateRoot: f.stateRoot}), {code: 'invalid_host_paths_config'});
  }
  assert.equal(validateHostPathsConfig({homeDir: path.join(f.root, 'missing')}, {verifyRoots: false}).homeDir, path.join(f.root, 'missing'));
  assert.throws(() => validateHostPathsConfig({defaultWorkspace: path.join(f.stateRoot, 'new')},
    {stateRoot: f.stateRoot, verifyRoots: false}), {code: 'invalid_host_paths_config'});
});

test('secret filename redlines cover credentials and keys but permit environment examples', () => {
  for (const filename of ['.env', '.env.production', '.envrc', '.ENV.local', 'id_rsa', 'id_ed25519.pub', 'id_custom',
    'authorized_keys', 'known_hosts', 'runtime-env.json', 'paper-credentials.json', 'assistant-token', 'http-token',
    'ws-token', '.netrc', '.npmrc', '.pypirc', '.bash_history', '.mysql_history', '.Xauthority',
    'cert.pem', 'cert.P12', 'cert.pfx', 'cert.jks', 'cert.keystore', 'db.kdbx']) assert(isRedlineFilename('/data/' + filename), filename);
  for (const filename of ['.env.example', '.env.sample', '.env.template', 'notes.env', 'data.csv', 'identity.csv']) {
    assert.equal(isRedlineFilename('/data/' + filename), false, filename);
  }
});

test('system and home redlines protect logical paths, including future profile names', t => {
  const f = fixture(t);
  assert.deepEqual(SYSTEM_REDLINE_PATHS, ['/boot', '/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d', '/proc', '/sys', '/dev', '/root']);
  for (const redline of SYSTEM_REDLINE_PATHS) {
    assert.throws(() => assertHostRedline(redline, f.raw), {code: 'files_redline_denied'});
    assert.throws(() => assertHostRedline(redline + '/child', f.raw), {code: 'files_redline_denied'});
  }
  assert(HOME_REDLINE_ENTRIES.includes('.cc-switch'));
  assert(!HOME_REDLINE_ENTRIES.includes('.config/ccswitch'));
  for (const entry of HOME_REDLINE_ENTRIES) {
    const filename = path.join(f.homeDir, entry.replace(/\*$/u, '-future'), 'private.csv');
    assert.throws(() => assertHostRedline(filename, f.raw), {code: 'files_redline_denied'}, entry);
  }
  assert.doesNotThrow(() => assertHostRedline(path.join(f.homeDir, '.config/ccswitch/config.json'), f.raw));
  assert.doesNotThrow(() => assertHostRedline('/etc/hosts', f.raw));
  assert.doesNotThrow(() => assertHostRedline(path.join(f.homeDir, '.env.example'), f.raw));
});

test('canonical redlines include symlinked roots and wildcard profile targets', t => {
  const f = fixture(t), target = path.join(f.root, 'external'); fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(f.homeDir, '.ssh'));
  const profileTarget = path.join(f.root, 'profile'); fs.mkdirSync(profileTarget);
  fs.symlinkSync(profileTarget, path.join(f.homeDir, '.claude-future'));
  const roots = buildRedlineSet(f.cfg, f.stateRoot);
  assert(roots.includes(target)); assert(roots.includes(profileTarget));
  for (const dest of [target, profileTarget]) {
    assert.throws(() => assertHostRedline(path.join(dest, 'new.csv'), {...f.raw, stateRoot: f.stateRoot}), {code: 'files_redline_denied'});
  }
});

test('custom state and additional redline roots stay blocked independently of home defaults', t => {
  const f = fixture(t), stateRoot = path.join(f.homeDir, 'service-state'), privateRoot = path.join(f.homeDir, 'private');
  for (const dir of [stateRoot, privateRoot]) fs.mkdirSync(dir);
  const cfg = validateHostPathsConfig({...f.raw, t3Roots: [privateRoot]}, {stateRoot});
  const redlines = buildRedlineSet(cfg, stateRoot);
  for (const root of [stateRoot, privateRoot]) {
    assert(redlines.includes(root));
    assert.throws(() => assertHostRedline(path.join(root, 'new.csv'), {...cfg, stateRoot}), {code: 'files_redline_denied'});
    assert.throws(() => resolveSafeUserPath(path.join(root, 'new.csv'), cfg, redlines), {code: 'files_redline_denied'});
  }
  assert.doesNotThrow(() => resolveSafeUserPath(path.join(f.homeDir, 'service-state-neighbor/new.csv'), cfg, redlines));
  assert.throws(() => validateHostPathsConfig({defaultWorkspace: stateRoot}, {stateRoot}), {code: 'invalid_host_paths_config'});
});

test('host guard checks symlink targets and missing descendants without allowing escape', t => {
  const f = fixture(t);
  const secret = path.join(f.stateRoot, 'secret.csv'); fs.writeFileSync(secret, 'secret');
  fs.symlinkSync(secret, path.join(f.defaultWorkspace, 'alias.csv'));
  fs.symlinkSync(f.stateRoot, path.join(f.defaultWorkspace, 'alias-dir'));
  fs.symlinkSync(path.join(f.stateRoot, 'missing'), path.join(f.defaultWorkspace, 'dangling'));
  fs.symlinkSync(path.join(f.defaultWorkspace, 'alias-dir'), path.join(f.defaultWorkspace, 'chain'));
  for (const name of ['alias.csv', 'alias-dir/new/file.csv', 'dangling/file.csv', 'chain/new.csv']) {
    assert.throws(() => assertHostRedline(path.join(f.defaultWorkspace, name), {...f.raw, stateRoot: f.stateRoot}), {code: 'files_redline_denied'});
  }
  fs.symlinkSync('.env.local', path.join(f.defaultWorkspace, 'secret-alias.csv'));
  assert.throws(() => assertHostRedline(path.join(f.defaultWorkspace, 'secret-alias.csv'), f.raw), {code: 'files_redline_denied'});
  fs.mkdirSync(path.join(f.stateRoot, 'nested'));
  fs.symlinkSync(path.join(f.stateRoot, 'nested'), path.join(f.defaultWorkspace, 'bridge'));
  fs.symlinkSync('bridge/../secret.csv', path.join(f.defaultWorkspace, 'dotdot.csv'));
  for (const filename of [path.join(f.defaultWorkspace, 'dotdot.csv'), f.defaultWorkspace + '/bridge/../secret.csv']) {
    assert.throws(() => assertHostRedline(filename, f.raw), {code: 'files_redline_denied'});
    assert.throws(() => resolveSafeUserPath(filename, f.cfg, f.redlines), {code: 'files_redline_denied'});
  }
  for (const key of ['homeDir', 'defaultWorkspace']) {
    assert.throws(() => validateHostPathsConfig({[key]: f.defaultWorkspace + '/bridge/../'}), {code: 'invalid_host_paths_config'});
  }
});

test('explicit allowed subpaths leave the state root and siblings blocked', t => {
  const f = fixture(t), workspace = path.join(f.stateRoot, 'workspace'); fs.mkdirSync(workspace);
  const options = {...f.raw, stateRoot: f.stateRoot, allowSubpaths: [workspace]};
  assert.doesNotThrow(() => assertHostRedline(path.join(workspace, 'notes.md'), options));
  assert.throws(() => assertHostRedline(f.stateRoot, options), {code: 'files_redline_denied'});
  for (const name of ['agents/session.json', 'workspace-neighbor/data', 'workspace/.env', 'workspace/id_custom', 'workspace/runtime-env.json']) {
    assert.throws(() => assertHostRedline(path.join(f.stateRoot, name), options), {code: 'files_redline_denied'});
  }
  fs.symlinkSync(path.join(f.stateRoot, 'agents'), path.join(workspace, 'escape'));
  assert.throws(() => assertHostRedline(path.join(workspace, 'escape/data'), options), {code: 'files_redline_denied'});
  const redlines = buildRedlineSet(f.cfg, f.stateRoot, {allowSubpaths: [workspace]});
  assert(redlines.includes(f.stateRoot), 'allowing a subpath must not remove its parent redline');
  assert.throws(() => resolveSafeUserPath(path.join(workspace, 'notes.md'), f.cfg, redlines), {code: 'files_redline_denied'});
});

test('user paths remain inside logical and canonical user roots, with optional root protection', t => {
  const f = fixture(t), filename = path.join(f.defaultWorkspace, 'sample.csv'); fs.writeFileSync(filename, 'a\n1');
  const checked = resolveSafeUserPath(filename, f.cfg, f.redlines);
  assert.equal(checked.path, filename); assert.equal(checked.canonicalPath, filename);
  assert.equal(checked.exists, true); assert(checked.lstat.isFile());
  assert.equal(resolveSafeUserPath(f.homeDir, f.cfg, f.redlines).exists, true);
  for (const root of [f.homeDir, f.defaultWorkspace]) assert.throws(() => resolveSafeUserPath(root, f.cfg, f.redlines,
    {allowRootItself: false}), {code: 'files_tier_root_protected'});
  for (const name of [path.join(f.root, 'outside.csv'), f.homeDir + '-neighbor/new.csv']) {
    assert.throws(() => resolveSafeUserPath(name, f.cfg, f.redlines), {code: 'files_path_outside_policy'});
  }
  for (const name of ['relative.csv', '', filename + '\n', '/' + 'a'.repeat(4096)]) {
    assert.throws(() => resolveSafeUserPath(name, f.cfg, f.redlines), {code: 'invalid_files_path'});
  }
  assert.throws(() => resolveSafeUserPath(path.join(f.homeDir, '.cc-switch/new.csv'), f.cfg, f.redlines), {code: 'files_redline_denied'});
});

test('read resolution follows safe links but rejects outside, redline and missing target escapes', t => {
  const f = fixture(t), safe = path.join(f.homeDir, 'safe'); fs.mkdirSync(safe);
  const file = path.join(safe, 'data.csv'); fs.writeFileSync(file, 'a\n1');
  const alias = path.join(f.defaultWorkspace, 'safe-link'); fs.symlinkSync(safe, alias);
  const checked = resolveSafeUserPath(path.join(alias, 'data.csv'), f.cfg, f.redlines);
  assert.equal(checked.canonicalPath, file); assert.equal(checked.exists, true);
  const absent = resolveSafeUserPath(path.join(alias, 'new/sub.csv'), f.cfg, f.redlines);
  assert.equal(absent.exists, false); assert.equal(absent.lstat, null); assert.equal(absent.canonicalPath, path.join(safe, 'new/sub.csv'));
  fs.mkdirSync(path.join(safe, 'nested'));
  fs.symlinkSync(path.join(safe, 'nested'), path.join(f.defaultWorkspace, 'bridge'));
  fs.symlinkSync('bridge/../data.csv', path.join(f.defaultWorkspace, 'dotdot.csv'));
  assert.equal(resolveSafeUserPath(path.join(f.defaultWorkspace, 'dotdot.csv'), f.cfg, f.redlines).canonicalPath, file);
  assert.equal(resolveSafeUserPath(f.defaultWorkspace + '/bridge/../data.csv', f.cfg, f.redlines).canonicalPath, file);
  for (const [name, target, code] of [['outside', f.root, 'files_path_outside_policy'], ['private', f.stateRoot, 'files_redline_denied'],
    ['dangling-outside', path.join(f.root, 'missing'), 'files_path_outside_policy']]) {
    const link = path.join(f.defaultWorkspace, name); fs.symlinkSync(target, link);
    assert.throws(() => resolveSafeUserPath(path.join(link, 'new.csv'), f.cfg, f.redlines), {code});
  }
  fs.symlinkSync(f.homeDir, path.join(f.defaultWorkspace, 'root-link'));
  assert.throws(() => resolveSafeUserPath(path.join(f.defaultWorkspace, 'root-link'), f.cfg, f.redlines,
    {allowRootItself: false}), {code: 'files_tier_root_protected'});
});

test('writes refuse all symlink ancestors, including safe and dangling links', t => {
  const f = fixture(t), real = path.join(f.defaultWorkspace, 'real'); fs.mkdirSync(real);
  for (const [name, dest] of [['alias', real], ['dangling', path.join(real, 'missing')]]) {
    const link = path.join(f.defaultWorkspace, name); fs.symlinkSync(dest, link);
    assert.throws(() => resolveSafeUserPath(path.join(link, 'new.csv'), f.cfg, f.redlines, {forWrite: true}), {code: 'files_symlink_not_allowed'});
  }
  const safe = resolveSafeUserPath(path.join(real, 'new.csv'), f.cfg, f.redlines, {forWrite: true});
  assert.equal(safe.exists, false); assert.equal(safe.canonicalPath, path.join(real, 'new.csv'));
});

test('workspace creation is nested, private and idempotent with no traversal or symlink writes', t => {
  const f = fixture(t), segments = ['mail-attachments', '2026-12-03'];
  const out = ensureWorkspaceSubdir(f.raw, segments, {stateRoot: f.stateRoot});
  assert.equal(out.directory, path.join(f.defaultWorkspace, ...segments));
  assert.equal(fs.statSync(out.directory).mode & 0o777, 0o700);
  assert.equal(ensureWorkspaceSubdir(f.raw, segments).directory, out.directory);
  assert.throws(() => ensureWorkspaceSubdir({homeDir: f.homeDir}, []), {code: 'files_root_unavailable'});
  for (const name of ['', '.', '..', '.hidden', '/escape', 'a/b', 'a\\b', 'bad\n']) {
    assert.throws(() => ensureWorkspaceSubdir(f.raw, [name]), {code: 'invalid_files_path'});
  }
  fs.writeFileSync(path.join(f.defaultWorkspace, 'file'), 'x');
  assert.throws(() => ensureWorkspaceSubdir(f.raw, ['file']), {code: 'files_not_directory'});
  fs.symlinkSync(out.directory, path.join(f.defaultWorkspace, 'alias'));
  assert.throws(() => ensureWorkspaceSubdir(f.raw, ['alias', 'new']), {code: 'files_symlink_not_allowed'});
  assert.throws(() => ensureWorkspaceSubdir(f.raw, ['runtime-env.json']), {code: 'files_redline_denied'});
});

test('host path config has a single runtime source', () => {
  const hostPaths = {homeDir: '/synthetic/home'};
  assert.equal(resolveHostPathsConfig({plugins: {entries: {'kurumi-host-control': {config: {hostPaths}}}}}), hostPaths);
  assert.equal(resolveHostPathsConfig({plugins: {entries: {'unrelated-plugin': {config: hostPaths}}}}), undefined);
  assert.equal(resolveHostPathsConfig(undefined), undefined);
});
