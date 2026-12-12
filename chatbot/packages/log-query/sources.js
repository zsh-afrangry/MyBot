// One source catalogue for CLI collection and the owner tool. Paths are never model input.
import path from 'node:path';
export const SOURCES=Object.freeze([
  'openclaw-runtime','openclaw-session','openclaw-trajectory','openclaw-receipt','snowluma','cron-runs','channel-delivery',
  'access-control','trace-events','host-admin','personal-reminders','personal-reminder-list','kurumi-memory','e7','flights',
  'papers','knowledgemap','proactive','snowluma-messages',
]);
export const QQ_SOURCES=Object.freeze(SOURCES.filter(id=>!['proactive','snowluma-messages'].includes(id)));
export const SEVERITIES=Object.freeze(['info','warn','error']);
export const CHANNELS=Object.freeze(['qq','cron','proactive','subagent']);
export const STAT_BUCKETS=Object.freeze(['5m','15m','30m','1h','6h','1d']);

export const DOMAINS=Object.freeze({
  openclaw: Object.freeze({sources: Object.freeze(['openclaw-runtime','openclaw-session','openclaw-trajectory','openclaw-receipt','cron-runs'])}),
  qq: Object.freeze({sources: Object.freeze(['snowluma','channel-delivery','trace-events']), traceKinds: Object.freeze(['qq.']), traceSources: Object.freeze(['kurumi-qq'])}),
  memory: Object.freeze({sources: Object.freeze(['kurumi-memory','trace-events']), traceKinds: Object.freeze(['memory.','session.idle_organize','session.silent_compact']), traceSources: Object.freeze(['session-maintenance'])}),
  reminders: Object.freeze({sources: Object.freeze(['personal-reminders','personal-reminder-list'])}),
  papers: Object.freeze({sources: Object.freeze(['papers'])}),
  knowledgemap: Object.freeze({sources: Object.freeze(['knowledgemap','trace-events']), traceKinds: Object.freeze(['bills.'])}),
  bills: Object.freeze({sources: Object.freeze(['knowledgemap','trace-events']), traceKinds: Object.freeze(['bills.']), knowledgemapBillsOnly: true}),
  mail: Object.freeze({sources: Object.freeze(['trace-events']), traceKinds: Object.freeze(['mail.']), traceSources: Object.freeze(['mail','kurumi-mail'])}),
  media: Object.freeze({sources: Object.freeze(['trace-events']), traceKinds: Object.freeze(['media.']), traceSources: Object.freeze(['media'])}),
  flights: Object.freeze({sources: Object.freeze(['flights'])}),
  e7: Object.freeze({sources: Object.freeze(['e7'])}),
  promilia: Object.freeze({sources: Object.freeze(['trace-events']), traceKinds: Object.freeze(['promilia.']), traceSources: Object.freeze(['promilia','kurumi-promilia'])}),
  host: Object.freeze({sources: Object.freeze(['host-admin','trace-events']), traceKinds: Object.freeze(['host_admin.','host.','coding.','files.','lease.','office.']), traceSources: Object.freeze(['host-admin','coding','files','scoped-lease'])}),
  access: Object.freeze({sources: Object.freeze(['access-control'])}),
  proactive: Object.freeze({sources: Object.freeze(['proactive'])}),
});
export const DOMAIN_NAMES=Object.freeze(Object.keys(DOMAINS));
export const QQ_DOMAIN_NAMES=Object.freeze(DOMAIN_NAMES.filter(name=>name!=='proactive'));

export function sourcesForDomains(domains = [], {allowed = SOURCES} = {}) {
  const allowSet = new Set(allowed);
  const picked = new Set();
  for (const name of domains) {
    const spec = DOMAINS[name];
    if (!spec) throw Error(`Unknown domain: ${name}`);
    for (const source of spec.sources) if (allowSet.has(source)) picked.add(source);
  }
  return [...picked];
}

export function matchesDomain(item, domain) {
  const spec = DOMAINS[domain];
  if (!spec) return false;
  const source = String(item?.source ?? '');
  const kind = String(item?.kind ?? '');
  if (spec.knowledgemapBillsOnly) {
    if (kind.startsWith('bills.')) return true;
    if (source === 'knowledgemap') {
      const target = `${item.data?.path ?? ''} ${item.data?.endpoint ?? ''} ${item.data?.action ?? ''} ${kind}`.toLowerCase();
      return target.includes('bill');
    }
    return false;
  }
  if (spec.sources.includes(source) && source !== 'trace-events') return true;
  if (spec.traceSources?.includes(source)) return true;
  if (spec.traceKinds?.some(prefix => kind.startsWith(prefix))) return true;
  return false;
}

export function matchesChannel(item, channel) {
  const source = String(item?.source ?? '');
  const kind = String(item?.kind ?? '');
  const c = item?.correlation ?? {};
  const sessionKey = String(c.sessionKey ?? '');
  if (channel === 'qq') {
    return ['snowluma','snowluma-messages','channel-delivery'].includes(source)
      || kind.startsWith('qq.')
      || sessionKey.includes(':kurumi-qq:')
      || Boolean(c.qqMessageId || c.senderId || c.recipientId);
  }
  if (channel === 'cron') {
    return kind === 'cron.run_state' || kind === 'cron.job_added' || Boolean(c.cronJobId) || sessionKey.includes(':cron:');
  }
  if (channel === 'proactive') {
    return source === 'proactive' || kind.startsWith('proactive.') || String(c.executionId ?? '').startsWith('proactive:');
  }
  if (channel === 'subagent') {
    return kind === 'subagent.task_run' || Boolean(c.childSessionKey) || item?.data?.tool === 'sessions_spawn' || sessionKey.includes(':subagent:');
  }
  return false;
}

export function traceSources(root,config={}) {
  const paperRoot=config.plugins?.entries?.['kurumi-papers']?.config?.root??path.join(root,'documents');
  return [
    ...[['trace-events','trace-events.jsonl'],['e7','e7-events.jsonl'],['flights','flight-events.jsonl'],['kurumi-memory','memory-events.jsonl'],['access-control','access-events.jsonl']]
      .map(([id,name])=>({id,file:path.join(root,'channel',name)})),
    {id:'papers',file:path.join(paperRoot,'events.jsonl'),paperRoot},
    ...['knowledgemap','proactive'].map(id=>({id,file:path.join(root,'state',id,'trace.jsonl')})),
  ];
}
