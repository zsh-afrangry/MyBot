// Offline unit and lifecycle tests for kurumi-host-admin (docs/37 Stage 1).
// Uses temporary SQLite and stubbed process runners; never invokes real sudo or systemd.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import * as core from '../../packages/confirmation-core/dist/index.js';
import {ownerPolicy, memberRow, context} from '../access-control/fixtures.mjs';
import {ownerInvocation} from '../../plugins/kurumi-host-admin/inbound.js';
import {createHostAdminPlugin} from '../../plugins/kurumi-host-admin/index.js';
import {
  buildActionPreview, parseSystemctlShow, validateHostAdminConfig,
} from '../../plugins/kurumi-host-admin/policy.js';
import {createHostAdminService} from '../../plugins/kurumi-host-admin/service.js';
import {HostAdminStore} from '../../plugins/kurumi-host-admin/store.js';
import {validateTemplateTarget} from '../../plugins/kurumi-host-admin/templates.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-host-admin-test-'));
after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));

const fakeSudo = path.join(tmpRoot, 'sudo-stub');
const fakeSystemctl = path.join(tmpRoot, 'systemctl-stub');
for (const file of [fakeSudo, fakeSystemctl]) {
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', {mode: 0o700});
}

const baseConfig = () => ({
  sudoCommand: fakeSudo,
  systemctlCommand: fakeSystemctl,
  helperCommand: '/usr/bin/true',
  timeoutMs: 5000,
  proposalTtlSeconds: 1800,
  actions: [{
    id: 'restart_todeskd',
    template: 'service.restart',
    target: 'todeskd.service',
    label: '重启远程桌面服务',
    impact: '重启期间远程桌面连接会短暂断开并需重新连接。',
    leaseEligible: false,
  }],
});

const makeActor = (qq = '365999865') => {
  const row = ownerPolicy(qq).subjects[0];
  const ctx = context(row);
  const scope = core.scopeFromToolContext(ctx);
  return {
    row,
    ctx,
    actor: {id: qq, owner: true},
    scope,
    inbound(text = '确认') {
      return {
        channel: 'kurumi-qq',
        accountId: 'default',
        senderId: qq,
        conversationId: `user:${qq}`,
        sessionKey: ctx.sessionKey,
        messageId: 'msg-' + Math.random().toString(16).slice(2),
        timestamp: this.nowMs,
        content: text,
        isGroup: false,
      };
    },
    nowMs: 1_800_000_000_000,
  };
};

test('validateHostAdminConfig rejects unknown templates, bad unit names, duplicates and unsafe paths', () => {
  const valid = validateHostAdminConfig(baseConfig(), validateTemplateTarget);
  assert.equal(valid.actions.length, 1);
  assert.equal(valid.byId.get('restart_todeskd').leaseEligible, false);

  const badConfigs = [
    null,
    {...baseConfig(), extraKey: true},
    {...baseConfig(), actions: []},
    {...baseConfig(), timeoutMs: 100},
    {...baseConfig(), proposalTtlSeconds: 10},
    {...baseConfig(), sudoCommand: 'sudo'},
    {...baseConfig(), sudoCommand: path.join(tmpRoot, '..', 'missing-sudo')},
    {...baseConfig(), sudoCommand: tmpRoot},
    {...baseConfig(), actions: [{...baseConfig().actions[0], template: 'shell.exec'}]},
    {...baseConfig(), actions: [{...baseConfig().actions[0], target: 'todeskd.timer'}]},
    {...baseConfig(), actions: [{...baseConfig().actions[0], target: '..evil.service'}]},
    {...baseConfig(), actions: [{...baseConfig().actions[0], target: '-flag.service'}]},
    {...baseConfig(), actions: [{...baseConfig().actions[0], target: '.hidden.service'}]},
    {...baseConfig(), actions: [{...baseConfig().actions[0], id: 'BadId'}]},
    {...baseConfig(), actions: [{...baseConfig().actions[0], label: ''}]},
    {...baseConfig(), actions: [{...baseConfig().actions[0], leaseEligible: 'yes'}]},
    {...baseConfig(), actions: [baseConfig().actions[0], baseConfig().actions[0]]},
  ];
  for (const cfg of badConfigs) {
    assert.throws(() => validateHostAdminConfig(cfg, validateTemplateTarget));
  }
});

test('buildActionPreview produces short human-readable QQ facts without UUID, SHA256 or raw paths', () => {
  const cfg = validateHostAdminConfig(baseConfig(), validateTemplateTarget);
  const {previewText, presentationFacts} = buildActionPreview(cfg.actions[0], {
    available: true,
    ActiveState: 'active',
    SubState: 'running',
    MainPID: '4123',
    ExecMainStartTimestamp: 'Tue 2026-11-24 00:10:00 CST',
  });
  assert.equal(presentationFacts.join('\n'), previewText);
  assert(previewText.length < 220, `preview too long: ${previewText.length}`);
  assert(previewText.includes('重启远程桌面服务'));
  assert(previewText.includes('todeskd.service'));
  assert(!/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/iu.test(previewText));
  assert(!/[a-f0-9]{32,}/iu.test(previewText));
  assert(!previewText.includes('/usr/bin/'));
  assert(!previewText.includes(tmpRoot));
});

test('parseSystemctlShow extracts only expected unit state fields', () => {
  const parsed = parseSystemctlShow('LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=778\nIgnoredKey=secret\n');
  assert.deepEqual(parsed, {LoadState: 'loaded', ActiveState: 'active', SubState: 'running', MainPID: '778'});
});

test('service enforces preview delivery, natural confirmation, no-replay, drift detection and owner isolation', async t => {
  const stateRoot = fs.mkdtempSync(path.join(tmpRoot, 'state-'));
  let nowMs = 1_800_000_000_000;
  const store = new HostAdminStore(stateRoot, () => nowMs);
  const off = core.registerConfirmationBackend({
    id: 'test-kurumi-host-admin',
    open: () => ({
      natural: store.natural,
      listInboundConfirmationCandidates: () => [],
      recordInboundConfirmation: () => false,
      close() {},
    }),
  });
  t.after(() => {
    off();
    store.close();
  });

  let pid = 1001;
  const execCalls = [];
  const runner = {
    async run({command, args}) {
      if (command === fakeSystemctl && args[0] === 'show') {
        return {
          ok: true, exitCode: 0, signal: null, timedOut: false, stderr: '',
          stdout: `LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=${pid}\nExecMainStartTimestamp=T${pid}\nUnitFileState=enabled\n`,
        };
      }
      if (command === fakeSudo) {
        execCalls.push({command, args});
        pid += 1;
        return {ok: true, exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: ''};
      }
      throw Error(`unexpected command ${command}`);
    },
  };

  let activeConfig = baseConfig();
  const traces = [];
  const service = createHostAdminService(() => activeConfig, store, {runner, trace: ev => traces.push(ev)});
  const helper = makeActor();
  helper.nowMs = nowMs;
  const req = {actor: helper.actor, scope: helper.scope, check() {}, correlation: {runId: 'run-1', sessionKey: helper.ctx.sessionKey}};

  // 1. Member and non-main contexts are rejected at boundary.
  const memberCfg = {channels: {'kurumi-qq': {ownerId: helper.row.qq, accessControl: {...ownerPolicy(helper.row.qq), subjects: [helper.row, memberRow()]}}}};
  assert.throws(() => ownerInvocation(context(memberRow()), memberCfg, {action: 'list'}), {code: 'capability_not_allowed'});
  assert.throws(() => ownerInvocation({...helper.ctx, agentId: 'researcher'}, memberCfg, {action: 'list'}), {code: 'untrusted_identity_context'});

  // 2. List & propose.
  const listed = await service({action: 'list'}, memberCfg, req);
  assert.equal(listed.ok, true);
  assert.equal(listed.actions[0].id, 'restart_todeskd');
  assert.equal(listed.actions[0].leaseEligible, false);

  const proposed = await service({action: 'propose', actionId: 'restart_todeskd'}, memberCfg, req);
  assert.equal(proposed.ok, true);
  assert.equal(proposed.status, 'pending');
  assert.equal(proposed.domain, 'host_sudo');
  assert.equal(proposed.beforeState.MainPID, '1001');
  assert.equal(traces.at(-1).kind, 'host_admin.proposed');

  // 3. Unconfirmed commit fails without calling sudo.
  await assert.rejects(() => service({action: 'commit', proposalId: proposed.proposalId}, memberCfg, req), {code: 'approval_required'});
  assert.equal(execCalls.length, 0);

  // 4. Present preview via confirmation-core, then test config drift detection.
  const previewEvent = helper.inbound('请求重启');
  assert.equal(core.prepareConfirmationPreview(previewEvent, {
    domain: 'host_sudo', proposalId: proposed.proposalId, payloadHash: proposed.payloadHash,
  }, proposed.previewText, proposed.presentationFacts), true);
  core.recordConfirmationDelivery({
    accountId: 'default',
    conversationId: previewEvent.conversationId,
    sourceMessageId: previewEvent.messageId,
    messageId: 'qq-preview-1',
    text: proposed.previewText,
  });

  nowMs += 2000;
  const confirmEvent = {...helper.inbound('确认'), timestamp: nowMs};
  core.captureNaturalConfirmationRequest(confirmEvent);
  const auth = core.confirmNaturalProposal(confirmEvent, {
    domain: 'host_sudo', proposalId: proposed.proposalId, payloadHash: proposed.payloadHash,
  }, nowMs);
  assert.equal(auth.ok, true);

  activeConfig = {...baseConfig(), actions: [{...baseConfig().actions[0], target: 'other.service'}]};
  await assert.rejects(() => service({action: 'commit', proposalId: proposed.proposalId}, memberCfg, req), {code: 'host_admin_action_changed'});
  assert.equal((await service({action: 'status', proposalId: proposed.proposalId}, memberCfg, req)).status, 'stale');
  assert.equal(execCalls.length, 0);

  // 5. Restore config and commit cleanly.
  activeConfig = baseConfig();
  const committed = await service({action: 'commit', proposalId: proposed.proposalId}, memberCfg, req);
  assert.equal(committed.ok, true);
  assert.equal(committed.status, 'succeeded');
  assert.equal(committed.verification.pidChanged, true);
  assert.equal(committed.beforeState.MainPID, '1001');
  assert.equal(committed.afterState.MainPID, '1002');
  assert.equal(committed.feedback.action, 'host_admin.service.restart');
  assert.equal(committed.feedback.status, 'succeeded');
  assert.deepEqual(execCalls, [{command: fakeSudo, args: ['-n', '--', '/usr/bin/true', 'service', 'restart', 'todeskd.service']}]);
  assert.equal(traces.at(-1).kind, 'host_admin.executed');

  // 6. Replay is refused and never invokes sudo again.
  await assert.rejects(() => service({action: 'commit', proposalId: proposed.proposalId}, memberCfg, req), {code: 'host_admin_already_submitted'});
  assert.equal(execCalls.length, 1);

  const st = await service({action: 'status', proposalId: proposed.proposalId}, memberCfg, req);
  assert.equal(st.status, 'succeeded');
  assert.equal(st.afterState.MainPID, '1002');
  assert.equal(st.currentState.MainPID, '1002');

  // 7. Expiration check.
  const expProp = await service({action: 'propose', actionId: 'restart_todeskd'}, memberCfg, req);
  nowMs += 2000 * 1000;
  await assert.rejects(() => service({action: 'commit', proposalId: expProp.proposalId}, memberCfg, req), {code: 'host_admin_proposal_expired'});
  assert.equal((await service({action: 'status', proposalId: expProp.proposalId}, memberCfg, req)).status, 'expired');
});

test('failed or timed-out execution consumes approval grant and refuses replay', async t => {
  for (const mode of ['sudo-fail', 'timeout', 'inactive-after']) {
    const stateRoot = fs.mkdtempSync(path.join(tmpRoot, `fail-${mode}-`));
    let nowMs = 1_800_000_000_000;
    const store = new HostAdminStore(stateRoot, () => nowMs);
    const off = core.registerConfirmationBackend({
      id: `test-host-admin-${mode}`,
      open: () => ({
        natural: store.natural,
        listInboundConfirmationCandidates: () => [],
        recordInboundConfirmation: () => false,
        close() {},
      }),
    });
    t.after(() => {
      off();
      store.close();
    });

    let sudoRuns = 0;
    let inspectedAfter = false;
    const runner = {
      async run({command}) {
        if (command === fakeSystemctl) {
          const active = mode === 'inactive-after' && inspectedAfter ? 'failed' : 'active';
          return {
            ok: true, exitCode: 0, signal: null, timedOut: false, stderr: '',
            stdout: `LoadState=loaded\nActiveState=${active}\nSubState=running\nMainPID=200\n`,
          };
        }
        sudoRuns += 1;
        inspectedAfter = true;
        if (mode === 'timeout') return {ok: false, exitCode: null, signal: 'SIGTERM', timedOut: true, stdout: '', stderr: ''};
        if (mode === 'sudo-fail') return {ok: false, exitCode: 1, signal: null, timedOut: false, stdout: '', stderr: 'a password is required'};
        return {ok: true, exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: ''};
      },
    };
    const service = createHostAdminService(baseConfig(), store, {runner, trace() {}});
    const helper = makeActor();
    const req = {actor: helper.actor, scope: helper.scope, check() {}};
    const memberCfg = {channels: {'kurumi-qq': {ownerId: helper.row.qq, accessControl: ownerPolicy(helper.row.qq)}}};

    const proposed = await service({action: 'propose', actionId: 'restart_todeskd'}, memberCfg, req);
    const pv = {...helper.inbound('preview'), timestamp: nowMs};
    core.prepareConfirmationPreview(pv, {domain: 'host_sudo', proposalId: proposed.proposalId, payloadHash: proposed.payloadHash},
      proposed.previewText, proposed.presentationFacts);
    core.recordConfirmationDelivery({
      accountId: 'default', conversationId: pv.conversationId, sourceMessageId: pv.messageId, messageId: 'pv-' + mode, text: proposed.previewText,
    });
    nowMs += 2000;
    const cf = {...helper.inbound('确认'), timestamp: nowMs};
    core.captureNaturalConfirmationRequest(cf);
    assert.equal(core.confirmNaturalProposal(cf, {
      domain: 'host_sudo', proposalId: proposed.proposalId, payloadHash: proposed.payloadHash,
    }, nowMs).ok, true);

    const committed = await service({action: 'commit', proposalId: proposed.proposalId}, memberCfg, req);
    assert.equal(committed.ok, false);
    assert.equal(committed.status, mode === 'timeout' ? 'unknown' : 'failed');
    assert.equal(committed.code, mode === 'timeout' ? 'host_admin_exec_timeout'
      : mode === 'sudo-fail' ? 'host_admin_sudo_failed' : 'host_admin_post_check_failed');
    assert.equal(sudoRuns, 1);

    await assert.rejects(() => service({action: 'commit', proposalId: proposed.proposalId}, memberCfg, req), {code: 'host_admin_already_submitted'});
    assert.equal(sudoRuns, 1);
  }
});

test('OpenClaw service manager starts/stops kurumi-host-admin and cleans up confirmation backend', async t => {
  const sdkDist = path.dirname(fileURLToPath(import.meta.resolve('openclaw')));
  const bundles = fs.readdirSync(sdkDist).filter(name => /^services-.*\.mjs$/.test(name)
    && fs.readFileSync(path.join(sdkDist, name), 'utf8').includes('function startPluginServices('));
  assert.equal(bundles.length, 1);
  const manager = await import(pathToFileURL(path.join(sdkDist, bundles[0])).href);
  const {GatewayScheduler} = await import(pathToFileURL(path.join(sdkDist, 'infra/gateway-scheduler.js')).href);
  const startPluginServices = Object.values(manager).find(value => typeof value === 'function' && value.name === 'startPluginServices');

  const stateRoot = fs.mkdtempSync(path.join(tmpRoot, 'lifecycle-'));
  const pluginCfg = baseConfig();
  const cfg = {plugins: {entries: {'kurumi-host-admin': {enabled: true, config: pluginCfg}}}};
  const plugin = createHostAdminPlugin({trace() {}});

  const discoveryTools = [];
  plugin.register({
    config: cfg, pluginConfig: pluginCfg, registrationMode: 'discovery',
    logger: {info() {}, warn() {}},
    registerService() { throw Error('discovery must not register service'); },
    registerTool(factory) { discoveryTools.push(factory); },
  });
  assert.equal(discoveryTools.length, 1);

  const services = [];
  let toolFactory;
  plugin.register({
    config: cfg, pluginConfig: pluginCfg, registrationMode: 'full',
    logger: {info() {}, warn() {}},
    runtime: {state: {resolveStateDir: () => stateRoot}},
    registerService(service) { services.push(service); },
    registerTool(factory) { toolFactory = factory; },
  });
  const before = core.confirmationBackendIds();
  const host = await startPluginServices({
    scheduler: new GatewayScheduler(), config: cfg, workspaceDir: stateRoot, throwOnStartError: true,
    registry: {plugins: [], services: services.map(service => ({pluginId: service.id, id: service.id, service}))},
  });
  t.after(() => host.stop());
  assert.deepEqual(core.confirmationBackendIds(), [...before, 'kurumi-host-admin'].sort());

  await host.stop();
  assert.deepEqual(core.confirmationBackendIds(), before);

  const helper = makeActor();
  const tool = toolFactory.create({
    ...helper.ctx,
    getRuntimeConfig: () => ({channels: {'kurumi-qq': {ownerId: helper.row.qq, accessControl: ownerPolicy(helper.row.qq)}}}),
  });
  const stoppedRes = await tool.execute('call-stopped', {action: 'list'});
  assert.deepEqual(stoppedRes.details, {ok: false, code: 'host_admin_unavailable'});
});

// Dynamic L2 scenarios use the same SQLite/confirmation backend as registered actions.
async function dynamicFixture(t, {applyPlugin, effect} = {}) {
  const root = fs.mkdtempSync(path.join(tmpRoot, 'dynamic-'));
  const stateRoot = path.join(root, 'state'), repoRoot = path.join(root, 'repo'), pluginPath = path.join(root, 'plugin');
  for (const dir of [stateRoot, path.join(repoRoot, 'config'), pluginPath]) fs.mkdirSync(dir, {recursive: true});
  const source = fileURLToPath(new URL('../../../', import.meta.url));
  for (const file of ['runtime.config.json', 'access-control.json']) fs.copyFileSync(path.join(source, 'config', file), path.join(repoRoot, 'config', file));
  fs.writeFileSync(path.join(stateRoot, 'openclaw.json'), '{ "plugins": {"allow": [], "load": {"paths": []}, "entries": {}} }\n');
  fs.writeFileSync(path.join(pluginPath, 'openclaw.plugin.json'), '{"id":"synthetic-plugin","configSchema":{"type":"object"}}');
  const debPath = path.join(root, 'fixture.deb'); fs.writeFileSync(debPath, 'synthetic DEB contents');
  let nowMs = 1_800_000_000_000;
  const store = new HostAdminStore(stateRoot, () => nowMs);
  const off = core.registerConfirmationBackend({id: 'dynamic-' + path.basename(root), open: () => ({natural: store.natural,
    listInboundConfirmationCandidates: () => [], recordInboundConfirmation: () => false, close() {}})});
  t.after(() => { off(); store.close(); });
  const actor = makeActor(); actor.nowMs = nowMs;
  const req = {actor: actor.actor, scope: actor.scope, check() {}};
  const runtimeConfig = {channels: {'kurumi-qq': {ownerId: actor.row.qq, accessControl: ownerPolicy(actor.row.qq)}}};
  const calls = [], installed = new Map([['existing-package', '1.0']]);
  let active = 'active', pid = 100;
  const success = stdout => ({ok: true, exitCode: 0, signal: null, timedOut: false, stdout, stderr: ''});
  const runner = {async run(spec) {
    calls.push(spec);
    if (spec.command === fakeSystemctl) return success(`LoadState=loaded\nActiveState=${active}\nMainPID=${pid}\n`);
    if (spec.command === '/usr/bin/apt-cache') return success('synthetic index');
    if (spec.command === '/usr/bin/dpkg') return success(' Package: fixture-package\n Version: 2.0\n');
    if (spec.command === '/usr/bin/dpkg-query') {
      const name = spec.args.at(-1), version = installed.get(name);
      return version ? success(`${name}\t${version}\tinstalled\n`) : {ok: false, exitCode: 1, stdout: '', stderr: ''};
    }
    assert.equal(spec.command, fakeSudo);
    assert.deepEqual(spec.args.slice(0, 3), ['-n', '--', '/usr/bin/true']);
    if (effect) return effect(spec);
    const [op, ...args] = spec.args.slice(3);
    if (op === 'service') { active = args[0] === 'stop' ? 'inactive' : 'active'; pid++; }
    else if (op === 'apt-install') for (const pkg of args) installed.set(pkg, '1.0');
    else if (op === 'apt-remove') for (const pkg of args) installed.delete(pkg);
    else if (op === 'dpkg-install') installed.set('fixture-package', '2.0');
    else assert.equal(op, 'apt-update');
    return success('');
  }};
  let config = baseConfig();
  const execute = createHostAdminService(() => config, store, {runner, repoRoot, applyPlugin});
  const run = args => execute(args, runtimeConfig, req);
  const approve = proposal => {
    const event = {...actor.inbound('预览'), timestamp: nowMs};
    assert(core.prepareConfirmationPreview(event, {domain: 'host_sudo', proposalId: proposal.proposalId, payloadHash: proposal.payloadHash}, proposal.previewText, proposal.presentationFacts));
    core.recordConfirmationDelivery({accountId: 'default', conversationId: event.conversationId, sourceMessageId: event.messageId,
      messageId: 'delivered-' + proposal.proposalId, text: proposal.previewText});
    nowMs += 2000;
    const confirm = {...actor.inbound('确认'), timestamp: nowMs};
    core.captureNaturalConfirmationRequest(confirm);
    assert.equal(core.confirmNaturalProposal(confirm, {domain: 'host_sudo', proposalId: proposal.proposalId, payloadHash: proposal.payloadHash}, nowMs).ok, true);
  };
  return {root, stateRoot, repoRoot, pluginPath, debPath, calls, store, installed, run, approve,
    sudoCalls: () => calls.filter(row => row.command === fakeSudo),
    driftService() { pid++; }, setConfig(value) { config = value; }};
}

for (const operation of ['start', 'stop', 'restart']) test(`service.manage ${operation} needs delivered confirmation, freezes exact argv, verifies state and refuses replay`, async t => {
  const f = await dynamicFixture(t);
  const p = await f.run({action: 'propose', template: 'service.manage', operation, target: 'fixture.service'});
  await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: 'approval_required'});
  assert.equal(f.sudoCalls().length, 0); f.approve(p);
  const r = await f.run({action: 'commit', proposalId: p.proposalId});
  assert.equal(r.status, 'succeeded');
  assert.equal(r.afterState.ActiveState, operation === 'stop' ? 'inactive' : 'active');
  assert.deepEqual(f.sudoCalls()[0].args, ['-n', '--', '/usr/bin/true', 'service', operation, 'fixture.service']);
  await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: 'host_admin_already_submitted'});
  assert.equal(f.sudoCalls().length, 1);
});

for (const operation of ['update', 'install', 'remove']) test(`pkg.apt ${operation} checks bounded packages and post-install/remove presence`, async t => {
  const f = await dynamicFixture(t);
  const packages = operation === 'update' ? undefined : [operation === 'remove' ? 'existing-package' : 'new-package'];
  const p = await f.run({action: 'propose', template: 'pkg.apt', operation, ...(packages ? {packages} : {})});
  await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: 'approval_required'});
  f.approve(p); const r = await f.run({action: 'commit', proposalId: p.proposalId});
  assert.equal(r.status, 'succeeded');
  assert.deepEqual(f.sudoCalls()[0].args.slice(3), [`apt-${operation}`, ...(packages ?? [])]);
  if (packages) assert.equal(r.afterState.packages[0].installed, operation === 'install');
});

test('pkg.dpkg_install resolves a normal local DEB, inspects metadata and verifies the exact installed version', async t => {
  const f = await dynamicFixture(t);
  const p = await f.run({action: 'propose', template: 'pkg.dpkg_install', debPath: f.debPath});
  f.approve(p); const r = await f.run({action: 'commit', proposalId: p.proposalId});
  assert.equal(r.status, 'succeeded'); assert.equal(r.afterState.packages[0].version, '2.0');
  assert.deepEqual(f.sudoCalls()[0].args.slice(3), ['dpkg-install', f.debPath]);
});

test('package commits reject a successful helper exit when the requested installed state is not observed', async t => {
  for (const args of [
    {template: 'pkg.apt', operation: 'install', packages: ['missing-package']},
    {template: 'pkg.apt', operation: 'remove', packages: ['existing-package']},
    {template: 'pkg.dpkg_install'},
  ]) {
    const f = await dynamicFixture(t, {effect: () => ({ok: true, exitCode: 0, stdout: '', stderr: ''})});
    const proposal = await f.run({action: 'propose', ...args, ...(args.template === 'pkg.dpkg_install' ? {debPath: f.debPath} : {})});
    f.approve(proposal);
    const result = await f.run({action: 'commit', proposalId: proposal.proposalId});
    assert.equal(result.status, 'failed'); assert.equal(result.code, 'host_admin_post_check_failed');
    await assert.rejects(() => f.run({action: 'commit', proposalId: proposal.proposalId}), {code: 'host_admin_already_submitted'});
    assert.equal(f.sudoCalls().length, 1);
  }
});

test('dynamic proposals reject argument injection, critical units, protected removals and redline DEBs before execution', async t => {
  const f = await dynamicFixture(t);
  const proposals = [
    {template: 'service.manage', operation: 'restart', target: 'a.service;id'},
    {template: 'service.manage', operation: 'reload', target: 'normal.service'},
    {template: 'service.manage', operation: 'stop', target: '-flag.service'},
    {template: 'service.manage', operation: 'stop', target: '../escape.service'},
    ...['ssh', 'sshd', 'dbus', 'NetworkManager', 'systemd-networkd', 'systemd-resolved', 'polkit', 'sudo'].map(name => ({template: 'service.manage', operation: 'stop', target: name + '.service'})),
    {template: 'pkg.apt', operation: 'install', packages: ['curl;id']},
    {template: 'pkg.apt', operation: 'install', packages: ['--allow-unauthenticated']},
    {template: 'pkg.apt', operation: 'install', packages: ['sudo-']},
    {template: 'pkg.apt', operation: 'remove', packages: ['fixture+']},
    {template: 'pkg.apt', operation: 'install', packages: []},
    {template: 'pkg.apt', operation: 'install', packages: Array.from({length: 17}, (_, i) => 'pkg' + i)},
    {template: 'pkg.apt', operation: 'update', packages: ['curl']},
    ...['systemd', 'sudo', 'openssh-server', 'openssh-client', 'libc6', 'apt', 'dpkg', 'bash', 'coreutils', 'network-manager', 'tailscale', 'nodejs'].map(pkg => ({template: 'pkg.apt', operation: 'remove', packages: [pkg]})),
    {template: 'pkg.dpkg_install', debPath: '/etc/shadow.deb'},
    {template: 'pkg.dpkg_install', debPath: f.debPath, command: 'arbitrary'},
    {template: 'service.manage', operation: 'restart', target: 'normal.service', actionId: 'restart_todeskd'},
  ];
  for (const args of proposals) await assert.rejects(() => f.run({action: 'propose', ...args}), undefined, JSON.stringify(args));
  assert.equal(f.calls.length, 0);
  const secret = path.join(f.stateRoot, 'private.deb'); fs.writeFileSync(secret, 'synthetic');
  const link = path.join(f.root, 'linked.deb'); fs.symlinkSync(secret, link);
  await assert.rejects(() => f.run({action: 'propose', template: 'pkg.dpkg_install', debPath: link}), {code: 'files_redline_denied'});
});

test('service baseline, helper configuration and DEB content drift are detected before claiming approval', async t => {
  for (const drift of ['service', 'helper', 'deb']) {
    const f = await dynamicFixture(t);
    const p = await f.run(drift === 'deb' ? {action: 'propose', template: 'pkg.dpkg_install', debPath: f.debPath}
      : {action: 'propose', template: 'service.manage', operation: 'restart', target: 'normal.service'});
    f.approve(p);
    if (drift === 'service') f.driftService();
    if (drift === 'helper') f.setConfig({...baseConfig(), helperCommand: '/usr/bin/false'});
    if (drift === 'deb') fs.appendFileSync(f.debPath, 'changed');
    await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: drift === 'helper' ? 'host_admin_action_changed' : 'host_admin_state_changed'});
    assert.equal(f.sudoCalls().length, 0); assert.equal(f.store.get(p.proposalId, '365999865').state, 'pending');
  }
});

test('plugin.manage enable, disable and remove require confirmation and preserve repository plugins', async t => {
  let applies = 0;
  const f = await dynamicFixture(t, {applyPlugin: async () => { applies++; return {ok: true, status: 'committed'}; }});
  for (const operation of ['enable', 'disable', 'remove']) {
    const args = {action: 'propose', template: 'plugin.manage', operation, pluginId: 'synthetic-plugin',
      ...(operation === 'enable' ? {pluginPath: f.pluginPath, pluginConfig: {enabledFeature: true}, tools: ['synthetic_tool'], allowUnlistedTools: false} : {})};
    const p = await f.run(args);
    await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: 'approval_required'});
    f.approve(p); const result = await f.run({action: 'commit', proposalId: p.proposalId});
    assert.equal(result.status, 'succeeded');
    const registry = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'experimental-plugins.json')));
    const live = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json')));
    if (operation === 'remove') { assert.equal(registry.plugins['synthetic-plugin'], undefined); assert.equal(live.plugins.entries['synthetic-plugin'], undefined); }
    else { assert.equal(registry.plugins['synthetic-plugin'].enabled, operation === 'enable'); assert.equal(live.plugins.entries['synthetic-plugin'].enabled, operation === 'enable'); }
    assert.equal(live.plugins.entries['kurumi-host-control'].enabled, true);
    await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: 'host_admin_already_submitted'});
  }
  assert.equal(applies, 3); assert.equal(f.sudoCalls().length, 0);
});

test('plugin.manage rejects built-in/canonical collisions, malformed manifests, untyped authority and state redlines', async t => {
  const f = await dynamicFixture(t);
  for (const args of [
    {pluginId: 'browser'}, {pluginId: 'kurumi-qq'}, {pluginId: 'cron'}, {pluginId: '../escape'},
    {tools: ['*']}, {allowUnlistedTools: 'yes'}, {pluginConfig: []}, {pluginPath: f.stateRoot},
  ]) await assert.rejects(() => f.run({action: 'propose', template: 'plugin.manage', operation: 'enable', pluginId: 'synthetic-plugin', pluginPath: f.pluginPath, ...args}));
  assert.equal(f.sudoCalls().length, 0);
});

test('plugin state drift prevents both registry writes and supervisor launch', async t => {
  let applies = 0;
  const f = await dynamicFixture(t, {applyPlugin: async () => { applies++; return {ok: true, status: 'committed'}; }});
  const p = await f.run({action: 'propose', template: 'plugin.manage', operation: 'enable', pluginId: 'synthetic-plugin', pluginPath: f.pluginPath});
  f.approve(p); fs.appendFileSync(path.join(f.stateRoot, 'openclaw.json'), '\n');
  await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: 'host_admin_state_changed'});
  assert.equal(applies, 0); assert.equal(fs.existsSync(path.join(f.stateRoot, 'experimental-plugins.json')), false);
});

test('plugin failure restores exact configuration and registry through the independent rollback runner', async t => {
  const {runPluginApply} = await import('../../../scripts/fusion/plugin-apply-runner.mjs');
  let restarts = 0;
  const f = await dynamicFixture(t, {applyPlugin: options => runPluginApply({...options, timeoutMs: 10,
    restartService: async () => { restarts++; }, waitForReady: async () => restarts > 1})});
  const before = fs.readFileSync(path.join(f.stateRoot, 'openclaw.json'));
  const registry = '{ "version": 1, "plugins": {} }\n'; fs.writeFileSync(path.join(f.stateRoot, 'experimental-plugins.json'), registry);
  const p = await f.run({action: 'propose', template: 'plugin.manage', operation: 'enable', pluginId: 'synthetic-plugin', pluginPath: f.pluginPath});
  f.approve(p); const result = await f.run({action: 'commit', proposalId: p.proposalId});
  assert.equal(result.status, 'rolled_back'); assert.equal(result.ok, false); assert.equal(result.verification.recovered, true);
  assert.equal(restarts, 2); assert.deepEqual(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json')), before);
  assert.equal(fs.readFileSync(path.join(f.stateRoot, 'experimental-plugins.json'), 'utf8'), registry);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'state/host-admin/last-plugin-apply.json'))).status, 'rolled_back');
  await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: 'host_admin_already_submitted'});
});

test('supervisor launch failure restores preimages and consumes the approval exactly once', async t => {
  const f = await dynamicFixture(t, {applyPlugin: async () => { throw Error('synthetic launch failure'); }});
  const before = fs.readFileSync(path.join(f.stateRoot, 'openclaw.json'));
  const p = await f.run({action: 'propose', template: 'plugin.manage', operation: 'enable', pluginId: 'synthetic-plugin', pluginPath: f.pluginPath});
  f.approve(p); const result = await f.run({action: 'commit', proposalId: p.proposalId});
  assert.equal(result.status, 'unknown'); assert.equal(result.code, 'host_admin_exec_unknown');
  assert.deepEqual(fs.readFileSync(path.join(f.stateRoot, 'openclaw.json')), before);
  assert.equal(fs.existsSync(path.join(f.stateRoot, 'experimental-plugins.json')), false);
  assert.equal(fs.existsSync(path.join(f.stateRoot, 'state/host-admin/plugin-apply.lock')), false);
});

test('scheduled plugin apply reconciles the external receipt without re-executing', async t => {
  const f = await dynamicFixture(t, {applyPlugin: async () => ({ok: true, status: 'scheduled'})});
  const p = await f.run({action: 'propose', template: 'plugin.manage', operation: 'enable', pluginId: 'synthetic-plugin', pluginPath: f.pluginPath});
  f.approve(p); const result = await f.run({action: 'commit', proposalId: p.proposalId});
  assert.equal(result.status, 'scheduled');
  fs.writeFileSync(path.join(f.stateRoot, 'state/host-admin/last-plugin-apply.json'), JSON.stringify({proposalId: p.proposalId, status: 'committed', ok: true}));
  assert.equal((await f.run({action: 'status', proposalId: p.proposalId})).status, 'succeeded');
  await assert.rejects(() => f.run({action: 'commit', proposalId: p.proposalId}), {code: 'host_admin_already_submitted'});
});
