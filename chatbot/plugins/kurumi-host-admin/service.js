import {randomUUID} from 'node:crypto';
import {businessFeedback} from '../../packages/feedback-core/index.js';
import {DOMAIN, HostAdminError, actionIdPattern, assertFields, buildActionPreview, fail,
  proposalIdPattern, sha256, validateHostAdminConfig} from './policy.js';
import {createProcessRunner, dynamicAction, getTemplate, validateTemplateTarget} from './templates.js';
import {createPluginManager} from './plugin-manager.js';

const PROPOSE_FIELDS = {
  'service.manage': ['operation', 'target'], 'pkg.apt': ['operation', 'packages'],
  'pkg.dpkg_install': ['debPath'], 'plugin.manage': ['operation', 'pluginId', 'pluginPath', 'pluginConfig', 'tools', 'allowUnlistedTools'],
};
const summary = action => ({id: action.id, template: action.template, target: action.target,
  label: action.label, impact: action.impact, leaseEligible: action.leaseEligible});
const feedback = (plan, status, extra = {}) => businessFeedback('host_admin.' + plan.template, status, {
  actionId: plan.actionId, template: plan.template, target: plan.target, leaseEligible: plan.leaseEligible,
  beforeState: plan.beforeState, ...extra,
});

export function createHostAdminService(rawConfig, store, {runner, trace, verifyExecutables = true,
  stateRoot = store.stateRoot, repoRoot, applyPlugin} = {}) {
  const inflight = new Set();
  const pluginManager = createPluginManager({stateRoot, repoRoot, applyPlugin});
  const resolveConfig = () => validateHostAdminConfig(typeof rawConfig === 'function' ? rawConfig() : rawConfig,
    validateTemplateTarget, {verifyExecutables});
  const templateFor = action => action.template === 'plugin.manage' ? {
    commandSpec: (_action, cfg) => ({plugin: action, rollbackTimeoutMs: cfg.rollbackTimeoutMs}),
    inspect: () => pluginManager.inspect(action),
  } : getTemplate(action.template);
  const specHash = (action, cfg) => sha256(JSON.stringify(templateFor(action).commandSpec(action, cfg)));
  const resolvePlan = (cfg, plan) => {
    const action = plan.dynamic ? (plan.template === 'plugin.manage'
      ? pluginManager.resolve(plan.action) : dynamicAction(plan.action, {stateRoot})) : cfg.byId.get(plan.actionId);
    if (!action || sha256(JSON.stringify(action)) !== plan.actionHash || specHash(action, cfg) !== plan.commandSpecHash) fail('host_admin_action_changed');
    return {action, template: templateFor(action)};
  };
  const emit = (kind, actor, plan, proposalId, correlation, data) => trace?.({source: 'host-admin', kind,
    correlation: {...correlation, subjectId: actor.id, proposalId},
    data: {actionId: plan.actionId, template: plan.template, target: plan.target, leaseEligible: false, ...data}});

  return async function execute(args, _config, {actor, scope, check, correlation = {}}) {
    const cfg = resolveConfig();
    const execRunner = runner ?? createProcessRunner({timeoutMs: cfg.timeoutMs});
    const allowed = args?.action === 'propose'
      ? ['action', 'actionId', 'template', ...(PROPOSE_FIELDS[args.template] ?? [])]
      : args?.action === 'list' ? ['action'] : ['action', 'proposalId'];
    assertFields(args, allowed);
    switch (args.action) {
      case 'list':
        return {ok: true, actions: cfg.actions.map(summary), templates: Object.keys(PROPOSE_FIELDS), recent: store.listRecent(actor.id, 10)};
      case 'propose': {
        let action;
        const dynamic = args.template !== undefined;
        if (dynamic) {
          if (args.actionId !== undefined || !Object.hasOwn(PROPOSE_FIELDS, args.template)) fail('invalid_host_admin_arguments');
          action = args.template === 'plugin.manage' ? pluginManager.resolve(args) : dynamicAction(args, {stateRoot});
        } else {
          if (typeof args.actionId !== 'string' || !actionIdPattern.test(args.actionId)) fail('invalid_host_admin_action_id');
          action = cfg.byId.get(args.actionId);
          if (!action) fail('unknown_host_admin_action_id');
        }
        const template = templateFor(action);
        const beforeState = await template.inspect(action, cfg, execRunner);
        check();
        const plan = {actionId: action.id, template: action.template, target: action.target, leaseEligible: false,
          dynamic, action, actionHash: sha256(JSON.stringify(action)), commandSpecHash: specHash(action, cfg), beforeState};
        const proposal = store.propose(plan, actor.id, scope, randomUUID(), cfg.proposalTtlSeconds);
        const preview = buildActionPreview(action, beforeState);
        emit('host_admin.proposed', actor, plan, proposal.proposalId, correlation, {beforeState});
        return {ok: true, status: 'pending', ...proposal, ...summary(action), actionId: action.id, beforeState, ...preview};
      }
      case 'commit': {
        if (!proposalIdPattern.test(args.proposalId ?? '')) fail('invalid_proposal_id');
        const id = args.proposalId;
        if (inflight.has(id)) fail('host_admin_already_submitted');
        const row = store.get(id, actor.id);
        if (row.state === 'expired') fail('host_admin_proposal_expired');
        if (row.state !== 'pending') fail('host_admin_already_submitted');
        const {action, template} = resolvePlan(cfg, row.plan);
        check();
        inflight.add(id);
        try {
          const liveBefore = await template.inspect(action, cfg, execRunner);
          if (sha256(JSON.stringify(liveBefore)) !== sha256(JSON.stringify(row.plan.beforeState))) fail('host_admin_state_changed');
          const claimed = store.claim(id, actor.id, scope, plan => { resolvePlan(resolveConfig(), plan); check(); });
          let result, afterState = null, outcome;
          try {
            if (action.template === 'plugin.manage') {
              result = await pluginManager.apply(action, cfg, id);
              outcome = {state: result.status === 'committed' ? 'succeeded' : result.status,
                verification: result, ...(result.status === 'rolled_back' ? {code: 'host_admin_plugin_rolled_back'} : {})};
            } else {
              result = await execRunner.run(template.commandSpec(action, cfg));
              afterState = await template.inspect(action, cfg, execRunner);
              outcome = template.verifyOutcome(claimed.plan.beforeState, afterState, result, action);
            }
          } catch (error) {
            // The approval is already consumed. Record an explicit uncertain outcome; never replay.
            outcome = {state: 'unknown', code: error instanceof HostAdminError ? error.code : 'host_admin_exec_unknown',
              verification: {executed: result?.ok === true}};
          }
          store.finish(id, actor.id, {state: outcome.state, code: outcome.code, afterState,
            execSummary: {verification: outcome.verification, exitCode: result?.exitCode ?? null, timedOut: Boolean(result?.timedOut)}});
          emit('host_admin.executed', actor, row.plan, id, correlation, {status: outcome.state, beforeState: row.plan.beforeState,
            afterState, verification: outcome.verification, ...(outcome.code ? {code: outcome.code} : {})});
          return {ok: ['succeeded', 'scheduled'].includes(outcome.state), status: outcome.state, proposalId: id,
            actionId: action.id, template: action.template, target: action.target, leaseEligible: false,
            ...(outcome.code ? {code: outcome.code} : {}), beforeState: row.plan.beforeState, afterState, verification: outcome.verification,
            feedback: feedback(row.plan, outcome.state, {proposalId: id, afterState, verification: outcome.verification, code: outcome.code})};
        } finally { inflight.delete(id); }
      }
      case 'status': {
        if (!proposalIdPattern.test(args.proposalId ?? '')) fail('invalid_proposal_id');
        let row = store.get(args.proposalId, actor.id), currentState = null, configMatches = false;
        if (row.plan.template === 'plugin.manage' && ['scheduled', 'executing'].includes(row.state)) {
          const result = pluginManager.result(row.id);
          if (result && ['committed', 'rolled_back'].includes(result.status)) {
            store.finish(row.id, actor.id, {state: result.status === 'committed' ? 'succeeded' : 'rolled_back',
              code: result.status === 'rolled_back' ? 'host_admin_plugin_rolled_back' : undefined, execSummary: {verification: result}});
            row = store.get(row.id, actor.id);
          }
        }
        try {
          const {action, template} = resolvePlan(cfg, row.plan);
          configMatches = true;
          currentState = await template.inspect(action, cfg, execRunner);
        } catch (error) { if (!(error instanceof HostAdminError) && !error.code?.startsWith('experimental_')) throw error; }
        const status = row.state === 'pending' && !configMatches ? 'stale' : row.state === 'executing' ? 'unknown' : row.state;
        return {ok: true, domain: DOMAIN, proposalId: row.id, status, actionId: row.plan.actionId, template: row.plan.template,
          target: row.plan.target, leaseEligible: false, expiresAtUtc: row.expires_at_utc, beforeState: row.plan.beforeState,
          afterState: row.afterState, currentState, ...(row.execResult?.verification ? {verification: row.execResult.verification} : {}),
          ...(row.error ? {code: row.error} : {}), feedback: feedback(row.plan, status, {proposalId: row.id})};
      }
      default: fail('unknown_host_admin_action');
    }
  };
}
