// L3 checks at the trusted native-tool boundary. This is a host policy, not a shell sandbox.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {assertHostRedline, HostPathError} from '../host-paths/index.js';

const fail = code => { throw Object.assign(Error(code), {code}); };
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const execFields = new Set(['title', 'command', 'workdir', 'timeoutSeconds', 'host', 'node', 'ask', 'pty', 'elevated', 'background', 'yieldMs', 'awaitResults', 'durable']);
const privileges = new Set(['sudo', 'su', 'pkexec', 'doas']);
const wrappers = new Set(['command', 'builtin', 'exec', 'env', 'nohup', 'timeout', 'nice', 'setsid', 'stdbuf', 'xargs']);
const wrapperOperands = {
  exec: ['-a'], env: ['-u', '--unset', '-C', '--chdir', '-a', '--argv0', '-S', '--split-string'],
  timeout: ['-k', '--kill-after', '-s', '--signal'], nice: ['-n', '--adjustment'],
  stdbuf: ['-i', '--input', '-o', '--output', '-e', '--error'],
  xargs: ['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-L', '--max-lines', '-n', '--max-args',
    '-P', '--max-procs', '-s', '--max-chars', '--process-slot-var'],
};
const shells = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh']);
const envKeys = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TMP', 'TEMP',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];

// Keep quoted words intact; comments are discarded only at a shell word boundary.
// Command substitutions are inspected recursively even inside double quotes.
function shellTokens(source) {
  const tokens = [];
  let value = '', started = false, quoted = null;
  const flush = () => { if (started) tokens.push({word: value}); value = ''; started = false; };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\' && quoted !== "'") { started = true; if (source[i + 1] !== '\n') value += source[++i] ?? ''; else i++; continue; }
    if ((ch === '"' || ch === "'") && (!quoted || quoted === ch)) { quoted = quoted ? null : ch; started = true; continue; }
    if (quoted !== "'" && ch === '$' && source[i + 1] === '(') {
      let depth = 1, end = i + 2;
      for (; end < source.length && depth; end++) { if (source[end] === '(') depth++; if (source[end] === ')') depth--; }
      if (depth) fail('host_guard_invalid_command');
      tokens.push({subcommand: source.slice(i + 2, end - 1)}); i = end - 1; started = true; continue;
    }
    if (quoted !== "'" && ch === '`') {
      const end = source.indexOf('`', i + 1);
      if (end < 0) fail('host_guard_invalid_command');
      tokens.push({subcommand: source.slice(i + 1, end)}); i = end; started = true; continue;
    }
    if (!quoted && ch === '#' && !started) { while (i < source.length && source[i] !== '\n') i++; flush(); tokens.push({op: ';'}); continue; }
    if (!quoted && /\s/u.test(ch)) { flush(); if (ch === '\n') tokens.push({op: ';'}); continue; }
    if (!quoted && /[;|&()<>]/u.test(ch)) { flush(); tokens.push({op: ch}); continue; }
    started = true; value += ch;
  }
  if (quoted) fail('host_guard_invalid_command');
  flush(); return tokens;
}

function resolvedPath(value, base, homeDir) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/u.test(value)) fail('host_guard_invalid_path');
  if (value === '~' || value.startsWith('~/')) value = homeDir + value.slice(1);
  // Keep .. segments until assertHostRedline has inspected symlink ancestors.
  return path.isAbsolute(value) ? value : base + path.sep + value;
}

function checkCommand(command, workdir, options, depth = 0) {
  if (depth > 16) fail('host_guard_invalid_command');
  const tokens = shellTokens(command);
  let atCommand = true, current = [], redirect = false, wrapper, operand;
  for (const token of tokens) {
    if (token.subcommand !== undefined) { checkCommand(token.subcommand, workdir, options, depth + 1); continue; }
    if (token.op) {
      if (['<', '>'].includes(token.op)) { redirect = true; continue; }
      atCommand = true; current = []; redirect = false; wrapper = operand = undefined; continue;
    }
    const word = token.word;
    // Scan literal paths in argv and interpreter snippets, including relative symlink ancestors.
    const expanded = word.replace(/\$(?:\{(HOME|PWD)\}|(HOME|PWD)\b)/gu,
      (_match, braced, bare) => (braced ?? bare) === 'HOME' ? options.homeDir : workdir);
    for (const candidate of [expanded, ...expanded.matchAll(/(?:~\/|\.{1,2}\/|\/)[^\s'"`;$|&()<>{}\[\],]+/gu)].map(x => typeof x === 'string' ? x : x[0])) {
      const value = candidate.replace(/^[^=\s]+=(?=[~/.])/u, '');
      if (value && !value.includes('\n') && !value.includes('\0')) {
        assertHostRedline(resolvedPath(value, workdir, options.homeDir), options);
      }
    }
    if (redirect) { redirect = false; continue; }
    if (atCommand && operand) {
      if (operand === 'split') checkCommand(word, workdir, options, depth + 1);
      operand = undefined; continue;
    }
    if (atCommand && wrapper === 'env' && /^(?:--split-string=|-S.)/u.test(word)) {
      checkCommand(word.startsWith('-S') ? word.slice(2) : word.slice('--split-string='.length), workdir, options, depth + 1);
      continue;
    }
    if (atCommand && wrapperOperands[wrapper]?.includes(word)) {
      operand = wrapper === 'env' && ['-S', '--split-string'].includes(word) ? 'split' : 'argument';
      continue;
    }
    if (atCommand && (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word) || ['!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', '{'].includes(word))) continue;
    const name = path.basename(word);
    if (atCommand && privileges.has(name)) fail('host_guard_sudo_forbidden');
    if (atCommand && (/^mkfs(?:\.|$)/u.test(name) || name === 'mkswap')) fail('host_guard_destructive_command');
    if (atCommand && wrappers.has(name)) { wrapper = name; continue; }
    if (atCommand && (word.startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/u.test(word))) continue;
    if (atCommand) { current = [name]; atCommand = false; }
    else current.push(word);
    if (shells.has(current[0]) && current.length > 2 && /^-[a-z]*c[a-z]*$/u.test(current.at(-2))) {
      checkCommand(word, workdir, options, depth + 1);
    }
    if (current[0] === 'rm' && current.some(arg => arg.startsWith('/') && path.normalize(arg) === '/')
      && current.some(arg => /^-[a-zA-Z]*[rR]/u.test(arg) || arg === '--recursive')) {
      fail('host_guard_destructive_command');
    }
    if (current[0] === 'dd' && /^of=\/dev(?:\/|$)/u.test(word)) fail('host_guard_destructive_command');
  }
}

function guardExec(params, config, options) {
  if (config?.mode !== 'host-guard' || typeof config.workdir !== 'string' || !path.isAbsolute(config.workdir)
    || !Number.isFinite(config.timeoutSeconds) || config.timeoutSeconds <= 0 || config.timeoutSeconds > 300) fail('host_guard_invalid_config');
  if (!params || typeof params !== 'object' || Array.isArray(params)
    || Object.keys(params).some(key => !execFields.has(key))
    || typeof params.command !== 'string' || !params.command.trim() || params.command.includes('\0')
    || (params.title !== undefined && (typeof params.title !== 'string' || params.title.length > 120 || params.title.includes('\0')))) fail('host_guard_invalid_parameters');
  if (params.host !== undefined && params.host !== 'gateway') fail('host_guard_host_forbidden');
  if (params.node != null || params.elevated === true) fail('host_guard_sudo_forbidden');
  const timeout = params.timeoutSeconds ?? config.timeoutSeconds;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > config.timeoutSeconds) fail('host_guard_timeout_out_of_range');
  const workdir = resolvedPath(params.workdir ?? config.workdir, config.workdir, options.homeDir);
  assertHostRedline(workdir, options);
  if (!fs.statSync(workdir).isDirectory()) fail('host_guard_invalid_workdir');
  checkCommand(params.command, workdir, options);
  // Filter the outer execution environment dynamically in bash: preserve user tooling and proxies
  // that are actually set, while dropping credentials and startup injection variables.
  const casePattern = [...envKeys, 'NVM_*', 'CONDA_*', 'LC_*'].join('|');
  const inner = `_k_env=(); for _k in $(compgen -e); do `
    + `case "\${_k^^}" in *KEY*|*TOKEN*|*SECRET*|*PASSWORD*|*AUTH*) continue ;; esac; `
    + `case "\${_k^^}" in ${casePattern.toUpperCase()}) _k_env+=("$_k=\${!_k}") ;; esac; `
    + `done; exec /usr/bin/env -i "\${_k_env[@]}" `
    + ['/usr/bin/setpriv', '--no-new-privs', '--', '/bin/bash', '--noprofile', '--norc', '-c', params.command].map(quote).join(' ');
  const command = ['exec', '/bin/bash', '--noprofile', '--norc', '-c', inner].map(quote).join(' ');
  return {params: {...params, command, workdir, host: 'gateway', elevated: false, timeoutSeconds: timeout},
    scope: {mode: 'host-guard', workdir, timeoutSeconds: timeout}};
}

export function guardHostToolCall(event, execConfig, {stateRoot, workspaceDir, homeDir, hostPaths = {}} = {}) {
  const options = {stateRoot, homeDir: homeDir ?? hostPaths.homeDir ?? os.homedir(),
    t3Roots: [...(hostPaths.t3Roots ?? []), ...(execConfig?.t3Roots ?? [])], allowSubpaths: []};
  try {
    if (event.toolName === 'exec') return guardExec(event.params, execConfig, options);
    if (event.toolName === 'process') {
      // Process input can continue an interactive shell created by guarded exec.
      const params = event.params ?? {};
      const inputs = ['data', 'text', 'literal'].flatMap(key => typeof params[key] === 'string' ? [params[key]] : []);
      if (Array.isArray(params.keys)) inputs.push(params.keys.join(''));
      if (Array.isArray(params.hex)) {
        if (params.hex.some(value => typeof value !== 'string' || !/^[a-f0-9]{2}$/iu.test(value))) fail('host_guard_invalid_parameters');
        inputs.push(Buffer.from(params.hex.join(''), 'hex').toString('utf8'));
      }
      for (const input of inputs) checkCommand(input, execConfig?.workdir ?? options.homeDir, options);
      return;
    }
    if (!['read', 'write', 'edit', 'apply_patch'].includes(event.toolName)) return;
    const params = event.params ?? {};
    const paths = ['path', 'file_path', 'filePath', 'target_file'].filter(key => params[key] !== undefined).map(key => params[key]);
    if (event.toolName === 'apply_patch') {
      const patch = params.input ?? params.patch;
      if (typeof patch !== 'string') fail('host_guard_invalid_patch');
      for (const match of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gmu)) paths.push(match[1] ?? match[2]);
    }
    if (!paths.length) fail('host_guard_missing_path');
    if (event.toolName === 'read' && workspaceDir) options.allowSubpaths = [workspaceDir];
    for (const file of paths) assertHostRedline(resolvedPath(file, workspaceDir ?? execConfig?.workdir ?? options.homeDir, options.homeDir), options);
  } catch (error) {
    if (error instanceof HostPathError) return {block: true, blockReason: error.code === 'files_redline_denied' ? 'host_guard_redline_denied' : 'host_guard_invalid_path'};
    if (error.code?.startsWith('host_guard_')) return {block: true, blockReason: error.code,
      ...(error.code === 'host_guard_sudo_forbidden' ? {guidance: 'Use kurumi_host_admin with host_sudo confirmation.'} : {})};
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) return {block: true, blockReason: 'host_guard_path_unavailable'};
    throw error;
  }
}

export function confineOwnerExec(params, execConfig, options) {
  return guardHostToolCall({toolName: 'exec', params}, execConfig, options);
}
