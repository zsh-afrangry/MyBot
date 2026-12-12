// Explicit capability vocabulary and tool mapping. Contract: docs/24.
// A new tool/operation needs a mapping; an owner's role never grants future capabilities.
export const SHARED_PERMISSIONS = Object.freeze([
  'chat.use', 'commands.basic', 'search.use', 'qq.reply', 'qq.file.reply', 'qq.notify',
  'papers.import', 'papers.read', 'papers.translate', 'papers.cancel',
]);
export const OWNER_PERMISSIONS = Object.freeze([
  'papers.rename', 'documents.read', 'qq.workspace.send',
  'commands.admin', 'access.manage', 'stickers.use', 'voice.speak', 'mail.status', 'mail.draft', 'mail.send', 'mail.history',
  'mail.inbox.read', 'mail.inbox.attachment', 'mail.inbox.manage',
  'weather.read', 'profile.read', 'profile.manage', 'planning.read', 'planning.manage',
  'reminders.read', 'reminders.manage', 'reminder-list.read', 'reminder-list.manage', 'reminder-list.schedule',
  'memory.read', 'memory.manage', 'memory.raw.read', 'memory.organize', 'bills.read', 'bills.manage', 'tasks.research', 'tasks.read',
  'automations.read', 'automations.manage', 'sessions.read', 'e7.read', 'e7.image', 'flights.read', 'flights.track', 'host.exec', 'host.fs', 'host.process', 'host.subagent', 'host.browser', 'host.plugin', 'host.sudo.read', 'host.sudo.manage', 'logs.read',
  'proactive.read', 'proactive.manage', 'proactive.use', 'proactive.notify', 'media.read', 'media.interact',
  'promilia.read', 'promilia.calculate', 'promilia.plans.read', 'promilia.plans.manage',
  'promilia.account.read', 'promilia.account.manage', 'promilia.media.send',
]);
export const PERMISSIONS = Object.freeze([...SHARED_PERMISSIONS, ...OWNER_PERMISSIONS]);
export const MEMBER_TOOLS = Object.freeze(['session_status', 'web_search', 'web_fetch', 'kurumi_document', 'kurumi_translate', 'kurumi_document_send']);

const DIRECT = {
  read: 'host.fs', write: 'host.fs', edit: 'host.fs', apply_patch: 'host.fs',
  ls: 'host.fs', find: 'host.fs', grep: 'host.fs', pdf: 'host.fs', view_image: 'host.fs',
  skills_read: 'host.fs', skills_search: 'host.fs',
  process: 'host.exec', sessions_spawn: 'host.subagent', sessions_yield: 'host.subagent',
  subagents: 'host.subagent', agents_wait: 'host.subagent', agents_list: 'host.subagent', browser: 'host.browser',
  office_read: 'documents.read',
  kurumi_logs:'logs.read', dispatch_action:'chat.use', tool_search: 'chat.use', tool_describe:'chat.use', tool_call:'chat.use', session_status: 'chat.use', web_search: 'search.use', web_fetch: 'search.use', exec: 'host.exec', e7_image: 'e7.image',
  personal_weather_get_brief: 'weather.read', personal_profile_state_get: 'profile.read',
  personal_profile_change_propose: 'profile.manage', personal_profile_change_commit: 'profile.manage',
  personal_planning_state_get: 'planning.read', personal_planning_change_propose: 'planning.manage', personal_planning_change_commit: 'planning.manage',
  personal_reminder_state_get: 'reminders.read', personal_reminder_propose: 'reminders.manage', personal_reminder_commit: 'reminders.manage',
  personal_reminder_change_propose: 'reminders.manage', personal_reminder_change_commit: 'reminders.manage',
  personal_reminder_cancel_propose: 'reminders.manage', personal_reminder_cancel_commit: 'reminders.manage',
  personal_reminder_list_get: 'reminder-list.read',
  kurumi_sticker: 'stickers.use', kurumi_voice: 'voice.speak', email_status: 'mail.status', email_draft: 'mail.draft', email_send: 'mail.send',
  knowledge_bills_get: 'bills.read', knowledge_bill_add: 'bills.manage', knowledge_bill_manage: 'bills.manage',
  sessions_list: 'sessions.read', sessions_history: 'sessions.read',
  kurumi_document_send: 'qq.file.reply',
  kurumi_qq_send: 'qq.workspace.send',
};
const CONFIRMATION = {
  flights: ['flights.track', 'flights.track'],
  personal_reminder: ['reminders.read', 'reminders.manage'], personal_profile: ['profile.read', 'profile.manage'],
  planning: ['planning.read', 'planning.manage'], mail: ['mail.history', 'mail.send'],
  access: ['access.manage', 'access.manage'], host_sudo: ['host.sudo.read', 'host.sudo.manage'],
  bills_import: ['bills.read', 'bills.manage'], mail_inbox: ['mail.inbox.read', 'mail.inbox.manage'],
  media_interaction: ['media.interact', 'media.interact'],
  promilia_account: ['promilia.account.read', 'promilia.account.manage'],
};

function actions(groups, fallback) {
  const byAction = new Map(Object.entries(groups).flatMap(([permission, names]) => names.map(name => [name, permission])));
  return {
    resolve: args => byAction.get(args.action) ?? fallback,
    permissions: [...new Set([...byAction.values(), ...(fallback ? [fallback] : [])])],
  };
}

const promilia = actions({
  'promilia.read': ['discover', 'schema', 'search', 'read', 'media_list'],
  'promilia.media.send': ['media_send'],
  'promilia.calculate': ['calculate', 'result'],
  'promilia.plans.read': ['plan_list', 'plan_get', 'plan_compare'],
  'promilia.plans.manage': ['plan_save'],
  'promilia.account.read': ['account_summary', 'account_query', 'account_export'],
  'promilia.account.manage': ['account_import_preview', 'account_import', 'account_clear'],
});
const POLICIES = {
  kurumi_promilia: {
    ...promilia,
    resolve: args => args.action === 'schema' && args.resultId ? 'promilia.calculate' : promilia.resolve(args),
  },
  kurumi_media: actions({'media.read': ['read', 'discover', 'discussion', 'frames', 'notifications']}),
  kurumi_pdf: actions({'documents.read': ['open', 'extract', 'ocr', 'status', 'search', 'pages']}),
  kurumi_media_interaction: actions({'media.interact': ['propose', 'commit']}),
  email_outbox: actions({'mail.history': [undefined, null, 'list', 'audit', 'receipt', 'cancel']}),
  email_inbox: actions({
    'mail.inbox.read': ['folders', 'list', 'search', 'read', 'status', 'propose_access'],
    'mail.inbox.attachment': ['save_attachment'],
    'mail.inbox.manage': ['mark_read', 'mark_unread', 'propose_manage', 'commit_manage', 'commit_access'],
  }),
  personal_confirmation: {
    resolve: args => ['list', 'preview', 'confirm'].includes(args.action) && Object.hasOwn(CONFIRMATION, args.domain)
      ? CONFIRMATION[args.domain][args.action === 'confirm' ? 1 : 0] : undefined,
    permissions: [...new Set(Object.values(CONFIRMATION).flat())],
  },
  kurumi_access: actions({'access.manage': ['list', 'get', 'propose', 'commit', 'status']}),
  kurumi_host_admin: actions({'host.sudo.read': ['list', 'status'], 'host.sudo.manage': ['propose', 'commit']}),
  kurumi_proactive: actions({'proactive.read': ['status', 'records'], 'proactive.manage': ['pause', 'resume', 'record_put', 'record_remove'],
    'proactive.use': ['query', 'remember', 'forget', 'sources'], 'proactive.notify': ['notify']}),
  kurumi_flights: actions({'flights.read': ['query', 'reminder'],
    'flights.track': ['track_propose', 'track_commit', 'track_list', 'track_status', 'track_cancel']}),
  e7_data: actions({'e7.read': ['search', 'hero', 'artifact', 'dictionary', 'codes', 'news', 'builds', 'reviews', 'rankings', 'content', 'gvg', 'fates', 'packs']}),
  personal_reminder_list_manage: actions({'reminder-list.schedule': ['schedule', 'pause', 'resume', 'format']}, 'reminder-list.manage'),
  kurumi_memory: actions({'memory.read': ['list', 'search']}, 'memory.manage'),
  kurumi_memory_records: actions({'memory.read': ['search', 'get', 'history'],
    'memory.manage': ['write', 'revise', 'supersede', 'retract', 'forget']}),
  kurumi_memory_raw: actions({'memory.raw.read': ['around', 'search']}),
  kurumi_task: {
    resolve: args => args.action === 'start' && args.kind === 'research' ? 'tasks.research'
      : ['list', 'status', 'cancel'].includes(args.action) ? 'tasks.read' : undefined,
    permissions: ['tasks.read', 'tasks.research'],
  },
  automations: actions({'automations.read': ['list', 'get', 'status', 'runs']}, 'automations.manage'),
  kurumi_document: actions({'papers.rename': ['rename'], 'papers.import': ['fetch'], 'papers.read': ['list', 'get', 'find']}),
  kurumi_translate: actions({'papers.translate': ['start'], 'papers.read': ['status', 'list'], 'papers.cancel': ['cancel']}),
  knowledge_bill_import: actions({'bills.read': ['preview', 'status', 'batches'], 'bills.manage': ['commit']}),
};

export function toolPermission(name, args = {}) {
  if (Object.hasOwn(DIRECT, name)) return DIRECT[name];
  return Object.hasOwn(POLICIES, name) ? POLICIES[name].resolve(args) : undefined;
}

// Catalog view only. Execution still checks the one permission selected by actual arguments.
export function toolPermissions(name) {
  if (Object.hasOwn(DIRECT, name)) return [DIRECT[name]];
  return Object.hasOwn(POLICIES, name) ? [...POLICIES[name].permissions] : [];
}
