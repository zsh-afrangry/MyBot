// Offline host policy tests. Child stdout goes to files, never sandbox-blocked pipes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {confineOwnerExec, guardHostToolCall} from '../../packages/host-exec/index.js';
import {compileAccessConfig} from '../../packages/access-control/config.js';
import {BLOCKED_BUILTINS_IN_EXPERIMENTAL, toolPermission, toolPolicyDecision} from '../../packages/access-control/index.js';
import hostControl from '../../plugins/kurumi-host-control/index.js';
import qq from '../../plugins/kurumi-qq/index.js';
import {withAccess, memberRow, context} from '../access-control/fixtures.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-host-guard-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const homeDir = path.join(root, 'home'), workdir = path.join(homeDir, 'kurumi-space');
  const stateRoot = path.join(homeDir, '.openclaw-fusion'), workspaceDir = path.join(stateRoot, 'workspace');
  for (const dir of [workdir, workspaceDir, path.join(homeDir, '下载'), path.join(homeDir, '文档'), path.join(homeDir, '.config/ccswitch')]) fs.mkdirSync(dir, {recursive: true});
  const config = {mode: 'host-guard', workdir, timeoutSeconds: 120};
  const options = {stateRoot, workspaceDir, homeDir};
  const guard = (toolName, params) => guardHostToolCall({toolName, params}, config, options);
  return {root, homeDir, workdir, stateRoot, workspaceDir, config, options, guard};
}
const hostCtx = row => {
  const ctx = context(row);
  return {agentId: ctx.agentId, sessionKey: ctx.sessionKey, requester: {channel: ctx.messageChannel,
    accountId: 'default', senderId: ctx.requesterSenderId, senderIsOwner: ctx.senderIsOwner}};
};

test('L1 native paths work in downloads, documents, normal dot-config, repositories and tmp', t => {
  const f = fixture(t);
  for (const location of ['~/下载/中文.txt', '~/文档/note.md', '~/.config/ccswitch/settings.json', path.join(f.root, 'repo/new.js'), '/tmp/file.txt', '/etc/hosts']) {
    for (const tool of ['read', 'write', 'edit']) assert.equal(f.guard(tool, {file_path: location}), undefined, `${tool} ${location}`);
    assert.equal(f.guard('apply_patch', {input: `*** Begin Patch\n*** Add File: ${location}\n+ok\n*** End Patch`}), undefined);
  }
  const result = f.guard('exec', {command: 'node --version; python3 --version; echo sudo; grep sudo /etc/hosts'});
  assert(!result.block, result.blockReason);
  assert.equal(result.params.host, 'gateway');
  assert.equal(result.params.workdir, f.workdir);
});

test('L3 checks every path alias and every patch header, including moves and mixed patches', t => {
  const f = fixture(t);
  const redlines = ['~/.ssh/id_ed25519', '~/.gnupg/key', '~/.cc-switch/config.json', '~/kurumi-backups/backup',
    '~/snowluma/http-token', path.join(f.stateRoot, 'runtime-env.json'), '/etc/sudoers', '/etc/shadow', '/etc/sudoers.d/rule'];
  for (const target of redlines) {
    for (const key of ['path', 'file_path', 'filePath', 'target_file']) {
      for (const tool of ['read', 'write', 'edit']) assert.equal(f.guard(tool, {[key]: target}).blockReason, 'host_guard_redline_denied', `${tool} ${target}`);
    }
    for (const header of ['Add File', 'Update File', 'Delete File', 'Move to']) {
      assert.equal(f.guard('apply_patch', {patch: `*** Begin Patch\n*** Update File: safe.txt\n*** ${header}: ${target}\n*** End Patch`}).blockReason, 'host_guard_redline_denied');
    }
  }
  assert.equal(f.guard('read', {}).blockReason, 'host_guard_missing_path');
  assert.equal(f.guard('write', {path: null}).blockReason, 'host_guard_invalid_path');
  assert.equal(f.guard('apply_patch', {input: 'no file headers'}).blockReason, 'host_guard_missing_path');
});

test('workspace is readable but every native state-root write remains protected', t => {
  const f = fixture(t), memory = path.join(f.workspaceDir, 'MEMORY.md');
  assert.equal(f.guard('read', {path: memory}), undefined);
  for (const target of [memory, path.join(f.workspaceDir, 'AGENTS.md'), path.join(f.stateRoot, 'openclaw.json'), path.join(f.stateRoot, 'state/data.sqlite')]) {
    for (const tool of ['write', 'edit']) assert.equal(f.guard(tool, {path: target}).blockReason, 'host_guard_redline_denied');
    assert.equal(f.guard('apply_patch', {input: `*** Update File: ${target}`}).blockReason, 'host_guard_redline_denied');
  }
  assert.equal(f.guard('read', {path: path.join(f.workspaceDir, '.ssh/key')}), undefined);
  assert.equal(f.guard('read', {path: path.join(f.workspaceDir, 'runtime-env.json')}).blockReason, 'host_guard_redline_denied');
});

test('symlink and dangling symlink destinations cannot escape into a redline', t => {
  const f = fixture(t), links = [path.join(f.homeDir, '.ssh'), f.stateRoot, '/etc/sudoers.d'];
  for (const [i, target] of links.entries()) {
    const link = path.join(f.workdir, `link-${i}`); fs.symlinkSync(target, link);
    for (const tool of ['read', 'write', 'edit']) assert.equal(f.guard(tool, {path: path.join(link, 'new.txt')}).blockReason, 'host_guard_redline_denied');
    assert.equal(f.guard('exec', {command: `cat link-${i}/new.txt`}).blockReason, 'host_guard_redline_denied');
    assert.equal(f.guard('exec', {command: 'pwd', workdir: link}).blockReason, 'host_guard_redline_denied');
  }
  fs.symlinkSync(path.join(f.homeDir, '.ssh'), path.join(f.workspaceDir, 'escape'));
  assert.equal(f.guard('read', {path: path.join(f.workspaceDir, 'escape/key')}).blockReason, 'host_guard_redline_denied');
  const ordinary = path.join(f.homeDir, 'ordinary'); fs.mkdirSync(ordinary);
  fs.symlinkSync(ordinary, path.join(f.workdir, 'outside'));
  const escaped = f.workdir + '/outside/../.ssh/new.txt';
  for (const tool of ['read', 'write', 'edit']) assert.equal(f.guard(tool, {path: escaped}).blockReason, 'host_guard_redline_denied');
  assert.equal(f.guard('exec', {command: 'cat outside/../.ssh/new.txt'}).blockReason, 'host_guard_redline_denied');
});

test('privileged command positions are blocked through shell chains, quoting, wrappers and substitutions', t => {
  const f = fixture(t);
  for (const command of ['sudo id', '/usr/bin/sudo -n id', 'su root', 'pkexec id', 'doas id', 'echo ok; sudo id',
    'true && sudo id', 'env LANG=C sudo id', 'command sudo id', "s'u'do id", '\\sudo id',
    'env -u EXAMPLE sudo id', 'env --unset EXAMPLE /usr/bin/sudo id', 'env -C /tmp sudo id',
    "env -S 'sudo -n id'", "env --split-string='sudo -n id'", "env -S'sudo -n id'",
    'timeout --signal TERM 5 sudo id', 'nice --adjustment 5 sudo id', 'stdbuf -o L sudo id',
    'xargs -I item sudo id', 'exec -a display sudo id',
    "bash -c 'sudo id'", 'echo "$(sudo id)"', 'echo `sudo id`', 'if true; then sudo id; fi']) {
    const result = f.guard('exec', {command});
    assert.equal(result.blockReason, 'host_guard_sudo_forbidden', command);
    assert.match(result.guidance, /kurumi_host_admin/u);
  }
  for (const command of ['echo sudo', 'grep sudo /etc/hosts', "printf '%s' 'sudo id'", '# sudo id\necho okay', "bash -c 'echo sudo'",
    'env -u EXAMPLE grep sudo /etc/hosts', "env -S 'echo sudo'", 'timeout --signal TERM 5 echo sudo',
    'nice -n 5 echo sudo', 'stdbuf -o L echo sudo', 'xargs -I item echo sudo', 'exec -a display echo sudo']) {
    assert(!f.guard('exec', {command}).block, command);
  }
});

test('exec checks literal redlines, destructive root operations, workdir, host, environment and time bounds', t => {
  const f = fixture(t);
  for (const command of ['cat ~/.ssh/key', 'cat /etc/shadow', 'cat ~/.openclaw-fusion/runtime-env.json',
    'cat ~/.cc-switch/config', 'cat "$HOME/.ssh/key"', 'cat ${HOME}/.gnupg/key',
    "python3 -c 'open(\"/etc/sudoers\").read()'", 'mkfs.ext4 /tmp/disk', 'dd if=/tmp/source of=/dev/sda', 'rm -r -f /', 'rm // -r']) {
    assert(f.guard('exec', {command}).block, command);
  }
  for (const params of [{env: {}}, {env: {PATH: '/tmp'}}, {host: 'auto'}, {host: 'node'}, {node: 'remote'}, {elevated: true},
    {timeoutSeconds: 121}, {timeoutSeconds: 0}, {timeoutSeconds: '1'}, {timeoutSeconds: NaN}, {command: ''}, {command: '\0'}, {workdir: ''}]) {
    assert(f.guard('exec', {command: 'true', ...params}).block, JSON.stringify(params));
  }
  assert.equal(confineOwnerExec({command: 'true'}, undefined, f.options).blockReason, 'host_guard_invalid_config');
  assert.equal(f.guard('exec', {command: 'true', workdir: path.join(f.root, 'missing')}).blockReason, 'host_guard_path_unavailable');
  assert.equal(f.guard('process', {action: 'write', data: 'sudo id\n'}).blockReason, 'host_guard_sudo_forbidden');
  assert.equal(f.guard('process', {action: 'paste', text: 'cat $HOME/.ssh/key\n'}).blockReason, 'host_guard_redline_denied');
  assert.equal(f.guard('process', {action: 'send-keys', literal: 'sudo id\n'}).blockReason, 'host_guard_sudo_forbidden');
  assert.equal(f.guard('process', {action: 'send-keys', hex: [...Buffer.from('sudo id\n')].map(byte => byte.toString(16).padStart(2, '0'))}).blockReason, 'host_guard_sudo_forbidden');
  assert.equal(f.guard('process', {action: 'poll', sessionId: 'synthetic'}), undefined);
  assert(f.guard('exec', {command: 'true', awaitResults: true}).params);
  assert(f.guard('exec', {command: 'true', background: true, durable: true}).params);
  const title = "display $(touch title-must-not-run) 'quoted'";
  const result = f.guard('exec', {command: 'true', title, timeoutSeconds: 1});
  assert.equal(result.params.title, title); assert(!result.params.command.includes(title));
});

test('canonical host plugin configs validate their manifests, including disabled proactive settings', () => {
  const Ajv = createRequire(path.join(repo, 'node_modules/openclaw/package.json'))('ajv');
  const config = JSON.parse(fs.readFileSync(path.join(repo, 'config/runtime.config.json')));
  const ajv = new Ajv({strict: false, allErrors: true});
  for (const id of ['kurumi-host-control', 'kurumi-host-admin', 'kurumi-access-admin']) {
    const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'chatbot/plugins', id, 'openclaw.plugin.json')));
    const valid = ajv.compile(manifest.configSchema);
    assert(valid(config.plugins.entries[id].config), `${id}: ${JSON.stringify(valid.errors)}`);
    if (id === 'kurumi-host-control') assert.equal(valid({proactive: {enabled: true}}), false);
  }
});

test('guarded child strips all provider and gateway secrets while preserving HOME, PATH, proxies and user tooling', t => {
  const f = fixture(t), output = path.join(f.root, 'env.json');
  const secretNames = ['DEEPSEEK_API_KEY', 'TAVILY_API_KEY', 'CORTEX_API_KEY', 'KURUMI_MAIL_AUTH_CODE',
    'OPENAI_API_KEY', 'OPENCLAW_GATEWAY_TOKEN', 'OPENCLAW_OTHER_PRIVATE', 'HTTP_TOKEN', 'WS_TOKEN', 'UNLISTED_SECRET', 'BASH_ENV', 'ENV'];
  const env = {...process.env, HOME: f.homeDir, HTTP_PROXY: 'http://synthetic-proxy.invalid:4321',
    NVM_DIR: path.join(f.homeDir, 'nvm'), CONDA_PREFIX: path.join(f.homeDir, 'conda')};
  for (const key of secretNames) env[key] = 'synthetic-not-a-real-credential';
  const previous = {NVM_DIR: process.env.NVM_DIR, CONDA_PREFIX: process.env.CONDA_PREFIX};
  process.env.NVM_DIR = env.NVM_DIR; process.env.CONDA_PREFIX = env.CONDA_PREFIX;
  let result;
  try { result = f.guard('exec', {command: `${JSON.stringify(process.execPath)} -e 'process.stdout.write(JSON.stringify(process.env))'`}); }
  finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  assert(!result.block, result.blockReason);
  assert(!result.params.command.includes(env.HTTP_PROXY), 'proxy values must not be embedded in tool parameters');
  const fd = fs.openSync(output, 'w');
  let child;
  try { child = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', result.params.command], {cwd: f.workdir, env, stdio: ['ignore', fd, fd], timeout: 5000}); }
  finally { fs.closeSync(fd); }
  assert.equal(child.status, 0, fs.readFileSync(output, 'utf8'));
  const actual = JSON.parse(fs.readFileSync(output, 'utf8'));
  for (const key of secretNames) assert.equal(actual[key], undefined, key);
  for (const key of ['HOME', 'PATH', 'HTTP_PROXY', 'NVM_DIR', 'CONDA_PREFIX']) assert.equal(actual[key], env[key], key);
});

test('owner subagents inherit only verified, active owner capabilities and never member authority', () => {
  const cfg = withAccess({}); cfg.channels['kurumi-qq'].accessControl.subjects.push(memberRow());
  const [owner, member] = cfg.channels['kurumi-qq'].accessControl.subjects;
  const ctx = {...hostCtx(owner), sessionKey: 'agent:main:subagent:12345678-abcd-1234-abcd-123456789abc'};
  const event = {toolName: 'read', params: {path: '/tmp/file'}};
  for (const requester of [ctx.requester, undefined, {...ctx.requester, senderId: undefined}, {senderIsOwner: true}]) assert.equal(toolPolicyDecision(event, {...ctx, requester}, cfg), undefined);
  for (const bad of [{...ctx, requester: hostCtx(member).requester}, {...ctx, senderIsOwner: false},
    {...ctx, requester: {}}, {...ctx, requester: {senderIsOwner: false}},
    {...ctx, requester: {channel: 'other', senderIsOwner: true}}, {...ctx, requester: {senderId: member.qq, senderIsOwner: true}},
    {...ctx, requester: {...ctx.requester, senderIsOwner: false}}, {...ctx, agentId: 'qq-user-' + member.qq},
    {...ctx, sessionKey: 'agent:main:subagent:INVALID'}]) assert(toolPolicyDecision(event, bad, cfg)?.block);
  owner.permissions['host.subagent'] = false; assert.equal(toolPolicyDecision(event, ctx, cfg).blockReason, 'capability_not_allowed');
  owner.permissions['host.subagent'] = true; owner.permissions['host.fs'] = false;
  assert.equal(toolPolicyDecision(event, ctx, cfg).blockReason, 'capability_not_allowed');
});

test('experimental admission requires an enabled slot and explicit owner plugin capability; members and builtins fail closed', () => {
  const cfg = withAccess({}); cfg.channels['kurumi-qq'].accessControl.subjects.push(memberRow());
  const [owner, member] = cfg.channels['kurumi-qq'].accessControl.subjects;
  const registry = {version: 1, plugins: {synthetic: {enabled: true, tools: ['experimental_tool']}}};
  for (const ctx of [hostCtx(owner), {...hostCtx(owner), sessionKey: 'agent:main:subagent:abcd-1234'}]) {
    const detail = {};
    assert.equal(toolPolicyDecision({toolName: 'experimental_tool'}, ctx, cfg, {experimentalToolRegistry: registry, detail}), undefined);
    assert.equal(detail.experimental_plugin, true);
    assert.equal(toolPolicyDecision({toolName: 'unlisted_tool'}, ctx, cfg, {experimentalToolRegistry: registry}).blockReason, 'unmapped_tool');
  }
  const options = {experimentalToolRegistry: {plugins: {synthetic: {enabled: true, allowUnlistedTools: true}}}};
  for (const name of BLOCKED_BUILTINS_IN_EXPERIMENTAL) assert(toolPolicyDecision({toolName: name}, hostCtx(owner), cfg, options)?.block, name);
  assert.equal(toolPolicyDecision({toolName: 'experimental_tool'}, hostCtx(member), cfg, options).blockReason, 'unmapped_tool');
  registry.plugins.synthetic.enabled = false;
  assert.equal(toolPolicyDecision({toolName: 'experimental_tool'}, hostCtx(owner), cfg, {experimentalToolRegistry: registry}).blockReason, 'unmapped_tool');
  owner.permissions['host.plugin'] = false;
  assert.equal(toolPolicyDecision({toolName: 'experimental_tool'}, hostCtx(owner), cfg, options).blockReason, 'unmapped_tool');
});

test('QQ boundary applies host guard and audits experimental admission without command or file payload', t => {
  const f = fixture(t), cfg = withAccess({});
  cfg.agents = {entries: {main: {workspace: f.workspaceDir}}};
  let policy, service;
  qq.register({config: cfg, registerChannel() {}, registerTool() {}, registerTrustedToolPolicy(value) { policy = value; }});
  hostControl.register({config: cfg, pluginConfig: {exec: f.config, hostPaths: {homeDir: f.homeDir}},
    runtime: {state: {resolveStateDir: () => f.stateRoot}}, on() {}, registerTool() {}, registerService(value) { service = value; }, registerGatewayMethod() {}});
  const ctx = hostCtx(cfg.channels['kurumi-qq'].accessControl.subjects[0]);
  assert.equal(policy.evaluate({toolName: 'exec', params: {command: 'true'}}, ctx).blockReason, 'host_control_unavailable');
  service.start(); t.after(() => service.stop());
  assert(policy.evaluate({toolName: 'exec', params: {command: 'echo PRIVATE_COMMAND_SENTINEL'}}, ctx).params);
  assert.equal(policy.evaluate({toolName: 'write', params: {path: path.join(f.stateRoot, 'openclaw.json')}}, ctx).blockReason, 'host_guard_redline_denied');
  const missingAgent = {...ctx}; delete missingAgent.agentId;
  assert.equal(policy.evaluate({toolName: 'read', params: {path: path.join(f.homeDir, '.ssh/key')}}, missingAgent).blockReason, 'host_guard_redline_denied');
  assert(policy.evaluate({toolName: 'exec', params: {command: 'true'}}, missingAgent).params);
  const pluginPath = path.join(f.root, 'plugin'); fs.mkdirSync(pluginPath);
  fs.writeFileSync(path.join(pluginPath, 'openclaw.plugin.json'), '{"id":"synthetic"}');
  fs.writeFileSync(path.join(f.stateRoot, 'experimental-plugins.json'), JSON.stringify({version: 1, plugins: {synthetic: {path: pluginPath, enabled: true, tools: ['experimental_tool'], addedAt: '2026-12-03T00:00:00Z'}}}));
  assert.equal(policy.evaluate({toolName: 'experimental_tool', params: {text: 'PRIVATE_PLUGIN_PAYLOAD'}}, ctx), undefined);
  const audit = fs.readFileSync(path.join(f.stateRoot, 'channel/access-events.jsonl'), 'utf8');
  assert(audit.includes('"experimental_plugin":true'));
  assert(!audit.includes('PRIVATE_COMMAND_SENTINEL')); assert(!audit.includes('PRIVATE_PLUGIN_PAYLOAD'));
});

test('canonical config unlocks main only and keeps researcher and members explicitly narrow', () => {
  const source = JSON.parse(fs.readFileSync(path.join(repo, 'config/runtime.config.json')));
  const access = JSON.parse(fs.readFileSync(path.join(repo, 'config/access-control.json')));
  const cfg = compileAccessConfig(source, access), main = cfg.agents.entries.main;
  assert.equal(access.revision, 32); assert.equal(main.tools.profile, 'full');
  assert(main.tools.alsoAllow.includes('kurumi_qq_send'));
  assert.deepEqual(main.tools.deny, ['message', 'gateway']); assert.deepEqual(cfg.tools.deny, ['message', 'gateway']);
  assert.equal(cfg.tools.fs.workspaceOnly, false); assert.equal(main.tools.exec.timeoutSeconds, 120);
  assert.equal(cfg.agents.defaults.subagents.model, 'cortex/gpt-6.1-sol');
  assert.equal(main.subagents.thinking, 'max'); assert.deepEqual(main.subagents.allowAgents, ['main']);
  assert.equal(cfg.browser.headless, true); assert(cfg.plugins.allow.includes('browser'));
  assert.deepEqual(cfg.agents.entries.researcher, source.agents.entries.researcher);
  assert(!Object.values(cfg.agents.entries).filter(entry => entry !== main && entry !== source.agents.entries.researcher)
    .some(entry => entry.tools?.alsoAllow?.includes('kurumi_qq_send')));
  assert.equal(toolPermission('process'), 'host.exec');
  assert.equal(toolPermission('agents_wait'), 'host.subagent'); assert.equal(toolPermission('agents_list'), 'host.subagent');
  assert.equal(toolPermission('skills_read'), 'host.fs'); assert.equal(toolPermission('skills_search'), 'host.fs');
  assert.equal(toolPermission('plugins'), undefined);
  assert.equal(toolPermission('gateway'), undefined); assert.equal(toolPermission('message'), undefined);
  for (const row of access.subjects.filter(row => row.role !== 'owner')) {
    for (const permission of ['host.fs', 'host.process', 'host.subagent', 'host.browser', 'host.plugin']) assert.notEqual(row.permissions[permission], true);
    const member = cfg.agents.entries[`qq-user-${row.qq}`];
    if (member) for (const tool of ['browser', 'pdf', 'view_image', 'skills_read', 'skills_search', 'subagents', 'sessions_yield', 'agents_wait', 'agents_list', 'gateway']) assert(member.tools.deny.includes(tool));
  }
});

test('exec allows /dev/null redirections while /dev devices, traversals and native fs on /dev/null remain blocked', t => {
  const f = fixture(t);
  for (const command of ['ls /tmp 2>/dev/null', 'echo ok >/dev/null', 'cat </dev/null', "python3 -c 'print(1)' 2>/dev/null"]) {
    const res = f.guard('exec', {command});
    assert(!res.block, `${command}: ${res.blockReason}`);
  }
  for (const command of ['cat /dev/sda', 'head /dev/mem', 'cat /dev/null/../sda', 'echo ok >/dev/null/file']) {
    assert.equal(f.guard('exec', {command}).blockReason, 'host_guard_redline_denied', command);
  }
  for (const tool of ['read', 'write', 'edit']) {
    assert.equal(f.guard(tool, {path: '/dev/null'}).blockReason, 'host_guard_redline_denied', `${tool} /dev/null`);
  }
});

test('exec handles heredocs and quote-aware substitutions safely without weakening L3', t => {
  const f = fixture(t);
  const allowed = [
    "node <<'NODE'\n// don't break template literals\nconst s = `${1}: \"hi\"`;\nconsole.log(s);\nNODE",
    "python3 - <<'PY' | head -n 5\nprint(\"don't fail\")\nPY",
    "cat <<-'EOF'\n\thello 'world'\n\tEOF",
    "cat <<< 'hello heredoc'",
    'echo "$(printf \'a)b\')"',
  ];
  for (const command of allowed) {
    const res = f.guard('exec', {command});
    assert(!res.block, `${command}: ${res.blockReason}`);
  }
  for (const command of [
    "node <<'NODE'\nrequire('fs').readFileSync('/etc/shadow', 'utf8')\nNODE",
    "python3 <<'PY'\nopen('$HOME/.ssh/id_ed25519').read()\nPY",
    `node <<'NODE'\nrequire('fs').readFileSync('${path.join(f.stateRoot, 'runtime-env.json')}')\nNODE`,
  ]) {
    assert.equal(f.guard('exec', {command}).blockReason, 'host_guard_redline_denied', command);
  }
  for (const command of [
    'cat <<EOF\n$(sudo id)\nEOF',
    'cat <<EOF\n`sudo id`\nEOF',
    "cat <<EOF\n'$(sudo id)'\nEOF",
    "bash <<'EOF'\nsudo id\nEOF",
    "<<'EOF' bash\nsudo id\nEOF",
    "bash <<< 'sudo id'",
    'echo "$(sudo id)"',
  ]) {
    assert.equal(f.guard('exec', {command}).blockReason, 'host_guard_sudo_forbidden', command);
  }
  assert.equal(f.guard('exec', {command: "sh <<'EOF'\nrm -rf /\nEOF"}).blockReason, 'host_guard_destructive_command');
  assert.equal(f.guard('exec', {command: "node <<'EOF'\nconsole.log(1)"}).blockReason, 'host_guard_invalid_command');
});

test('skills_read and skills_search are owner-only (including owner subagents) while plugins remains denied', () => {
  const cfg = withAccess({}); cfg.channels['kurumi-qq'].accessControl.subjects.push(memberRow());
  const [owner, member] = cfg.channels['kurumi-qq'].accessControl.subjects;
  const subCtx = {...hostCtx(owner), sessionKey: 'agent:main:subagent:12345678-abcd-1234-abcd-123456789abc'};
  for (const toolName of ['skills_read', 'skills_search']) {
    assert.equal(toolPolicyDecision({toolName}, hostCtx(owner), cfg), undefined);
    assert.equal(toolPolicyDecision({toolName}, subCtx, cfg), undefined);
    assert(toolPolicyDecision({toolName}, hostCtx(member), cfg)?.block);
  }
  assert.equal(toolPolicyDecision({toolName: 'plugins', params: {action: 'list'}}, hostCtx(owner), cfg).blockReason, 'unmapped_tool');
  assert.equal(toolPolicyDecision({toolName: 'plugins', params: {action: 'list'}}, hostCtx(member), cfg).blockReason, 'unmapped_tool');
});

test('guardHostToolCall reuses precomputed redlineList for multi-token exec commands', t => {
  const f = fixture(t);
  const parts = Array.from({length: 100}, (_, i) => `echo /tmp/item-${i}`).join('; ');
  const t0 = performance.now();
  const res = f.guard('exec', {command: parts});
  const elapsedMs = performance.now() - t0;
  assert(!res.block, res.blockReason);
  assert(elapsedMs < 1000, `unexpectedly slow guard time: ${elapsedMs}ms`);
});
