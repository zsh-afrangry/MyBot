import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {assertHostRedline} from '../../packages/host-paths/index.js';
import {fail, parseSystemctlShow, sha256, validServiceTarget, validatePackages} from './policy.js';

const execFileAsync = promisify(execFile);
const CLEAN_ENV = Object.freeze({PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8'});
export function createProcessRunner({timeoutMs = 15000} = {}) {
  return {
    async run({command, args}) {
      try {
        const {stdout, stderr} = await execFileAsync(command, args, {
          shell: false, timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: 'utf8', env: CLEAN_ENV,
        });
        return {ok: true, exitCode: 0, signal: null, timedOut: false, stdout, stderr};
      } catch (error) {
        if (typeof error.code !== 'number' && !error.killed) throw error;
        return {ok: false, exitCode: typeof error.code === 'number' ? error.code : null,
          signal: error.signal ?? null, timedOut: Boolean(error.killed),
          stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '')};
      }
    },
  };
}

const helper = (cfg, args) => ({command: cfg.sudoCommand, args: ['-n', '--', cfg.helperCommand, ...args]});
function executionFailure(result) {
  if (!result) return {state: 'unknown', code: 'host_admin_exec_unknown', verification: {executed: false}};
  if (result.timedOut) return {state: 'unknown', code: 'host_admin_exec_timeout', verification: {executed: false, timedOut: true}};
  if (result.exitCode !== 0) return {state: 'failed', code: 'host_admin_sudo_failed', verification: {executed: false, exitCode: result.exitCode}};
}
function verified(result, after, matches, facts = {}) {
  return executionFailure(result) ?? (!after.available
    ? {state: 'unknown', code: 'host_admin_post_check_unavailable', verification: {executed: true, afterAvailable: false}}
    : {state: matches ? 'succeeded' : 'failed', ...(matches ? {} : {code: 'host_admin_post_check_failed'}),
      verification: {executed: true, exitCode: 0, ...facts}});
}
const service = {
  validateTarget: validServiceTarget,
  commandSpec: (action, cfg) => helper(cfg, ['service', action.operation ?? 'restart', action.target]),
  async inspect(action, cfg, runner) {
    const res = await runner.run({command: cfg.systemctlCommand,
      args: ['show', '--no-pager', '--property=LoadState,ActiveState,SubState,MainPID,ExecMainStartTimestamp,UnitFileState', '--', action.target]});
    if (!res.ok) return {available: false, code: res.timedOut ? 'systemctl_inspect_timeout' : 'systemctl_inspect_failed', exitCode: res.exitCode};
    const parsed = parseSystemctlShow(res.stdout);
    return parsed.ActiveState ? {available: true, ...parsed} : {available: false, code: 'systemctl_inspect_invalid'};
  },
  verifyOutcome(before, after, result, action) {
    const active = after?.ActiveState === 'active';
    const matches = action?.operation === 'stop' ? after?.ActiveState === 'inactive' : active;
    return verified(result, after, matches, {active,
      pidChanged: before?.MainPID != null && after?.MainPID != null ? before.MainPID !== after.MainPID : null,
      startedAtChanged: before?.ExecMainStartTimestamp != null && after?.ExecMainStartTimestamp != null
        ? before.ExecMainStartTimestamp !== after.ExecMainStartTimestamp : null});
  },
};
async function inspectPackages(packages, runner) {
  const values = [];
  for (const pkg of packages) {
    const res = await runner.run({command: '/usr/bin/dpkg-query', args: ['-W', '-f=${Package}\t${Version}\t${db:Status-Status}\n', '--', pkg]});
    if (!res.ok && res.exitCode !== 1) return {available: false, code: 'dpkg_query_unavailable'};
    const [name, version, status] = res.stdout.trim().split('\t');
    if (res.ok && (!name || !version || !status)) return {available: false, code: 'dpkg_query_invalid'};
    values.push({name: pkg, installed: res.ok && status === 'installed', ...(res.ok ? {version} : {})});
  }
  return {available: true, packages: values, summary: values.map(row => `${row.name}: ${row.installed ? row.version : '未安装'}`).join('；')};
}
const apt = {
  commandSpec: (action, cfg) => helper(cfg, [`apt-${action.operation}`, ...(action.packages ?? [])]),
  async inspect(action, _cfg, runner) {
    if (action.operation !== 'update') return inspectPackages(action.packages, runner);
    const res = await runner.run({command: '/usr/bin/apt-cache', args: ['policy']});
    return {available: res.ok, summary: res.ok ? '软件源索引可读取' : '软件源索引不可读取'};
  },
  verifyOutcome(_before, after, result, action) {
    const matches = action.operation === 'update' || after?.packages?.every(row => row.installed === (action.operation === 'install'));
    return verified(result, after, matches, {packages: after?.packages});
  },
};
const dpkg = {
  commandSpec: (action, cfg) => helper(cfg, ['dpkg-install', action.debPath]),
  async inspect(action, _cfg, runner) {
    const res = await runner.run({command: '/usr/bin/dpkg', args: ['-I', action.debPath]});
    const name = /^ Package: ([a-z0-9][a-z0-9+.-]*)$/mu.exec(res.stdout)?.[1];
    const version = /^ Version: (\S+)$/mu.exec(res.stdout)?.[1];
    if (!res.ok || !name || !version) fail('host_admin_invalid_deb_metadata');
    return {...await inspectPackages([name], runner), packageName: name, packageVersion: version,
      debDigest: sha256(fs.readFileSync(action.debPath))};
  },
  verifyOutcome(_before, after, result) {
    return verified(result, after, after?.packages?.[0]?.installed && after.packages[0].version === after.packageVersion,
      {packages: after?.packages});
  },
};

export function dynamicAction(args, {stateRoot, homeDir = '/home/afrangry'} = {}) {
  const base = {id: `dynamic:${args.template}`, template: args.template, leaseEligible: false};
  switch (args.template) {
    case 'service.manage':
      if (!['start', 'stop', 'restart'].includes(args.operation) || !validServiceTarget(args.target)) fail('invalid_host_admin_service');
      return {...base, operation: args.operation, target: args.target, label: `${args.operation} ${args.target}`, impact: '服务状态将改变，相关连接可能中断。'};
    case 'pkg.apt': {
      if (!['update', 'install', 'remove'].includes(args.operation)) fail('invalid_host_admin_package_operation');
      if (args.operation === 'update' && args.packages !== undefined) fail('invalid_host_admin_packages');
      const packages = args.operation === 'update' ? [] : validatePackages(args.packages, args.operation);
      return {...base, operation: args.operation, ...(args.operation === 'update' ? {} : {packages}), target: packages.join(', ') || 'APT 软件源',
        label: `apt ${args.operation}`, impact: '更改系统软件或软件源索引；安装包脚本将以管理员权限运行。'};
    }
    case 'pkg.dpkg_install': {
      if (typeof args.debPath !== 'string' || !path.isAbsolute(args.debPath) || !args.debPath.endsWith('.deb')) fail('invalid_host_admin_deb_path');
      assertHostRedline(args.debPath, {homeDir, stateRoot});
      const real = fs.realpathSync(args.debPath);
      const roots = [path.join(homeDir, '下载'), path.join(homeDir, 'kurumi-space'), '/tmp'];
      const stat = fs.statSync(real);
      if (!roots.some(root => real.startsWith(root + path.sep)) || !real.endsWith('.deb') || !stat.isFile()
        || stat.nlink !== 1 || stat.uid !== process.getuid()) fail('invalid_host_admin_deb_path');
      return {...base, debPath: real, target: real, label: '安装本地 DEB 软件包', impact: '软件包脚本将以管理员权限运行。'};
    }
    default: fail('unknown_host_admin_template');
  }
}

export const TEMPLATES = Object.freeze({'service.restart': service, 'service.manage': service, 'pkg.apt': apt, 'pkg.dpkg_install': dpkg});
export const getTemplate = name => Object.hasOwn(TEMPLATES, name) ? TEMPLATES[name] : null;
export const validateTemplateTarget = (name, target) => name === 'service.restart' && validServiceTarget(target);
