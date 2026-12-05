// Offline format contracts: synthetic data and temporary SQLite only; no model or QQ.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DEFAULT_DIGEST_FORMAT, normalizeDigestFormat, digestFacts, formatDigest} from '../../plugins/personal-reminder-list/formatter.js';
import {validateFormatCommand} from '../../plugins/personal-reminder-list/model.js';
import {ListStore} from '../../plugins/personal-reminder-list/store.js';
import {ListControlStore, registerRemoteList} from '../../plugins/personal-reminder-list/remote.js';
import {manageList, createListApplication} from '../../plugins/personal-reminder-list/application.js';
import {createListRegistry} from '../../plugins/personal-reminder-list/adapters.js';
import {listIntent} from '../../plugins/personal-reminder-list/policy.js';
import {createReminderListPlugin, sharedToolDeclarations} from '../../plugins/personal-reminder-list/index.js';
import {registerDigestNotice} from '../../plugins/personal-reminder-list/notification.js';
import {toolPermission} from '../../packages/access-control/permissions.js';
import {withAccess, OWNER} from '../access-control/fixtures.mjs';

const AT = Date.parse('2026-12-05T08:00:05+08:00');
const sessionKey = `agent:main:kurumi-qq:direct:${OWNER}`;
const permit = (id = 'format-1') => ({raw: '提醒列表播报格式改成数字编号', actions: new Set(['format']), at: AT, messageId: id, sessionKey});
const sample = {id: 'km:7', title: '合成事项标题', ddl: '2026-12-06', content: '完整内容资料', note: '完整备注条件'};
const custom = {numbering: 'comma', fieldOrder: ['note', 'content', 'ddl'], showItemId: false, sortBy: 'ddl_asc'};
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'kurumi-list-format-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return root;
}
function fixture(t, Store = ListStore) {
  const options = {root: temp(t), ownerId: OWNER, now: () => AT}, store = new Store(options);
  t.after(() => store.close());
  return {options, store};
}
function event(raw, id = 'format-1') {
  return {ctx: {RawBody: raw, MessageSid: id, Timestamp: AT, CommandAuthorized: true, ChatType: 'direct',
    SenderId: OWNER, SessionKey: sessionKey, OriginatingChannel: 'kurumi-qq', OriginatingTo: 'user:' + OWNER}};
}

test('default facts retain the exact unnumbered layout and both entry points share item blocks', () => {
  const expected = ['未完成：1项；快照：2026-12-05 08:00（Asia/Shanghai）',
    '事项：合成事项标题〔km:7〕\nDDL：2026-12-06 当日结束\n内容：完整内容资料\n备注：完整备注条件'];
  assert.deepEqual(digestFacts([sample], AT), expected);
  assert.equal(formatDigest([sample], AT), '提醒列表 · 2026-12-05 08:00（Asia/Shanghai）\n未完成 1 项：\n' + expected[1]);
  assert.equal(formatDigest([], AT), '');
  assert.deepEqual(digestFacts([], AT), ['未完成：0项；快照：2026-12-05 08:00（Asia/Shanghai）']);
});

for (const [numbering, prefix] of [['none', '事项：'], ['dot', '1. '], ['comma', '1、'], ['alpha', 'A. ']]) {
  test(`${numbering} numbering renders every item identically through both entry points`, () => {
    const items = Array.from({length: 53}, (_, i) => ({...sample, id: 'km:' + (i + 1), title: '事项' + (i + 1)}));
    const blocks = digestFacts(items, AT, {numbering}).slice(1);
    assert.equal(blocks.length, items.length);
    assert.equal(blocks[0], `${prefix}事项1〔km:1〕\nDDL：2026-12-06 当日结束\n内容：完整内容资料\n备注：完整备注条件`);
    if (numbering === 'alpha') {
      for (const [index, label] of [[25, 'Z'], [26, 'AA'], [51, 'AZ'], [52, 'BA']]) assert.equal(blocks[index].split('\n')[0], `${label}. 事项${index + 1}〔km:${index + 1}〕`);
    } else {
      const last = numbering === 'none' ? '事项：' : numbering === 'dot' ? '53. ' : '53、';
      assert.equal(blocks[52].split('\n')[0], `${last}事项53〔km:53〕`);
    }
    assert.equal(formatDigest(items, AT, {numbering}).split('\n').slice(2).join('\n'), blocks.join('\n'));
  });
}

test('all field permutations preserve each fact, toggle IDs and omit only empty optional fields', () => {
  const fields = {ddl: 'DDL：2026-12-06 当日结束', content: '内容：完整内容资料', note: '备注：完整备注条件'};
  for (const fieldOrder of [['ddl', 'content', 'note'], ['ddl', 'note', 'content'], ['content', 'ddl', 'note'],
    ['content', 'note', 'ddl'], ['note', 'ddl', 'content'], ['note', 'content', 'ddl']]) {
    for (const showItemId of [true, false]) {
      const format = {fieldOrder, showItemId}, expected = `事项：${sample.title}${showItemId ? '〔km:7〕' : ''}\n` + fieldOrder.map(field => fields[field]).join('\n');
      assert.equal(digestFacts([sample], AT, format)[1], expected);
      assert.equal(formatDigest([sample], AT, format).split('\n').slice(2).join('\n'), expected);
    }
  }
  assert.equal(digestFacts([{...sample, ddl: null, content: '', note: null}], AT, custom)[1], '1、合成事项标题\nDDL：未设 DDL');
  assert.equal(digestFacts([{...sample, ddl: '2026-12-06T09:30'}], AT)[1].split('\n')[1], 'DDL：2026-12-06 09:30');
});

test('deadline sorting is stable, uses Shanghai end-of-day or exact epochs and never changes inputs', () => {
  const items = Object.freeze([
    {id: 'none1', ddl: null, deadlineMs: 0}, {id: 'later', ddl: '2026-12-07'},
    {id: 'date', ddl: '2026-12-06'}, {id: 'tie1', ddl: '2026-12-06T23:59'},
    {id: 'early', ddl: '2026-12-06T08:00'}, {id: 'tie2', ddl: '2026-12-06T23:59'},
    {id: 'exact', ddl: '2026-12-06', deadlineMs: Date.parse('2026-12-07T00:00:00+08:00')}, {id: 'none2', ddl: null},
  ].map(item => Object.freeze({...item, title: item.id})));
  const titles = format => digestFacts(items, AT, {...format, showItemId: false}).slice(1).map(block => block.split('\n')[0]);
  assert.deepEqual(titles({sortBy: 'api_default'}), items.map(item => '事项：' + item.id));
  assert.deepEqual(titles({sortBy: 'ddl_asc', numbering: 'dot'}), ['early', 'date', 'tie1', 'tie2', 'exact', 'later', 'none1', 'none2'].map((id, i) => `${i + 1}. ${id}`));
  assert.deepEqual(items.map(item => item.id), ['none1', 'later', 'date', 'tie1', 'early', 'tie2', 'exact', 'none2']);
  assert.equal(formatDigest(items, AT, {sortBy: 'ddl_asc'}).split('\n').slice(2).join('\n'), digestFacts(items, AT, {sortBy: 'ddl_asc'}).slice(1).join('\n'));
});

test('normalization merges partial changes, rejects invalid values and keeps independent arrays', () => {
  assert.deepEqual(normalizeDigestFormat(), DEFAULT_DIGEST_FORMAT);
  assert.deepEqual(normalizeDigestFormat({}), DEFAULT_DIGEST_FORMAT);
  assert.deepEqual(normalizeDigestFormat({numbering: 'dot'}, custom), {...custom, numbering: 'dot'});
  const normalized = normalizeDigestFormat(undefined, custom);
  normalized.fieldOrder.reverse();
  assert.deepEqual(custom.fieldOrder, ['note', 'content', 'ddl']);
  const defaults = normalizeDigestFormat(); defaults.fieldOrder.reverse();
  assert.deepEqual(DEFAULT_DIGEST_FORMAT.fieldOrder, ['ddl', 'content', 'note']);
  for (const value of [null, [], 'dot', 1, new Date(0), Object.create({numbering: 'dot'})]) assert.throws(() => normalizeDigestFormat(value), /plain object/);
  for (const [format, message] of [
    [{numbering: 'roman'}, /numbering/], [{numbering: undefined}, /numbering/], [{showItemId: 'false'}, /showItemId/], [{showItemId: 0}, /showItemId/],
    [{sortBy: 'title'}, /sortBy/], [{fieldOrder: 'ddl,content,note'}, /fieldOrder/], [{fieldOrder: []}, /fieldOrder/],
    [{fieldOrder: ['ddl', 'note']}, /fieldOrder/], [{fieldOrder: ['ddl', 'ddl', 'note']}, /fieldOrder/],
    [{fieldOrder: ['ddl', 'title', 'note']}, /fieldOrder/], [{fieldOrder: ['ddl', 'content', 'note', 'id']}, /fieldOrder/],
    [{fieldOrder: ['ddl', 'content', ,]}, /fieldOrder/], [{template: '${title}'}, /Unknown/], [JSON.parse('{"__proto__":{}}'), /Unknown/],
  ]) assert.throws(() => normalizeDigestFormat(format), message);
  assert.throws(() => normalizeDigestFormat({}, {...custom, numbering: 'roman'}), /numbering/);
});

test('format commands reject missing/empty objects, cross-action fields and invalid updates without writes', t => {
  const {store} = fixture(t);
  for (const args of [{action: 'format'}, ...[null, {}, [], new Date(0)].map(format => ({action: 'format', format})),
    {action: 'format', format: {numbering: 'dot'}, times: ['08:00']}, {action: 'format', format: {numbering: 'dot'}, title: '事项'},
    {action: 'format', format: {sortBy: 'title'}}, {action: 'format', format: {extra: true}},
    {action: 'add', title: '事项', format: {numbering: 'dot'}}, {action: 'pause', format: {numbering: 'dot'}}]) {
    assert.throws(() => manageList(store, args, permit()));
  }
  assert.throws(() => validateFormatCommand({action: 'pause', format: {numbering: 'dot'}}), /format parameters/);
  assert.equal(store.settings().version, 1);
  for (const table of ['items', 'audit', 'requests']) assert.equal(store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
});

test('format keeps the existing current-request and continuation boundaries without regex-gating natural phrasing', t => {
  const {store} = fixture(t), args = {action: 'format', format: custom};
  for (const p of [undefined, {...permit(), at: AT - 300000}, {...permit(), at: AT + 1},
    {...permit(), actions: new Set(['add']), continuation: true}]) {
    assert.throws(() => manageList(store, args, p));
  }
  const input = event('把提醒列表播报格式改成数字编号');
  assert.ok(listIntent(input.ctx, OWNER, {}, AT).actions.has('format'));
  for (const raw of ['提醒列表播报格式是什么意思？', '如果提醒列表播报格式改成数字编号', '请不要修改提醒列表播报格式']) {
    assert.equal(listIntent(event(raw).ctx, OWNER, {}, AT), undefined);
  }
  assert.equal(store.settings().version, 1); assert.equal(store.db.prepare('SELECT count(*) n FROM requests').get().n, 0);
  // Natural phrasing ("待做列表", "加上 1. 2. 3. 序号") with empty permit.actions succeeds on a fresh trusted request.
  const natural = manageList(store, {action: 'format', format: {numbering: 'dot', fieldOrder: ['ddl', 'note', 'content']}},
    {...permit('natural-format'), raw: '以后定时发待做列表加上 1. 2. 3. 序号，把备注放内容前面', actions: new Set()});
  assert.equal(natural.ok, true);
  assert.equal(natural.settings.format.numbering, 'dot');
  assert.deepEqual(natural.settings.format.fieldOrder, ['ddl', 'note', 'content']);
});

test('format updates persist, merge, audit and replay atomically with existing settings controls', t => {
  const {store, options} = fixture(t), args = {action: 'format', format: custom}, p = permit();
  const first = manageList(store, args, p, {runId: 'format-run'});
  assert.deepEqual(first, {ok: true, action: 'format', settings: {...store.settings(), version: 2, format: custom}});
  assert.equal(store.db.prepare('SELECT updated_ms FROM settings').get().updated_ms, AT);
  assert.deepEqual(JSON.parse(store.db.prepare('SELECT format_json FROM settings').get().format_json), custom);
  assert.equal(manageList(store, args, p).idempotent, true);
  assert.equal(store.settings().version, 2);
  assert.throws(() => manageList(store, {action: 'format', format: {numbering: 'dot'}}, p), /本次消息已经/);
  const second = manageList(store, {action: 'format', format: {numbering: 'dot'}}, permit('format-2'));
  assert.deepEqual(second.settings.format, {...custom, numbering: 'dot'});
  assert.equal(second.settings.version, 3);
  const audit = store.db.prepare("SELECT * FROM audit WHERE action='format' ORDER BY id").all();
  assert.equal(audit.length, 2); assert.equal(audit[0].item_id, null);
  assert.equal(audit[0].qq_message_id, p.messageId); assert.equal(audit[0].session_key, p.sessionKey); assert.equal(audit[0].run_id, 'format-run');
  assert.deepEqual(JSON.parse(audit[0].details_json), {settings: first.settings});
  const reopened = new ListStore({...options, defaultTimes: ['09:15']});
  try {
    assert.deepEqual(reopened.settings(), second.settings);
    assert.equal(manageList(reopened, args, p).idempotent, true);
    for (const command of [{action: 'schedule', times: ['09:15']}, {action: 'pause'}, {action: 'resume'}]) {
      reopened.changeSchedule(command, {});
      assert.deepEqual(reopened.settings().format, second.settings.format);
    }
  } finally {reopened.close();}
});

test('the synchronous adapter rejects a Promise-returning format mutation and rolls back settings/audit/replay', t => {
  const root = temp(t), registry = createListRegistry();
  registry.registerStore('invalid-format', options => {
    const store = new ListStore(options), change = store.changeFormat.bind(store);
    store.changeFormat = (...args) => Promise.resolve(change(...args));
    return store;
  });
  const application = createListApplication({registry, storeAdapter: 'invalid-format'}), store = application.openStore({root, ownerId: OWNER, now: () => AT});
  try {
    assert.throws(() => application.manageList(store, {action: 'format', format: custom}, permit()), /Async reminder-list store\.changeFormat/);
    assert.equal(store.settings().version, 1); assert.deepEqual(store.settings().format, DEFAULT_DIGEST_FORMAT);
    for (const table of ['audit', 'requests']) assert.equal(store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  } finally {store.close();}
});

test('opening a populated v1 database upgrades it in place once and preserves every legacy table', t => {
  const root = temp(t), dir = join(root, 'state/personal-reminder-list'); mkdirSync(dir, {recursive: true});
  const file = join(dir, 'list.sqlite'), db = new DatabaseSync(file);
  // Independent v1 schema fixture: no format column and no use of the new init SQL.
  db.exec(`CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT, note TEXT, ddl TEXT, deadline_ms INTEGER,
    status TEXT NOT NULL CHECK(status IN ('active','completed','void','expired')), version INTEGER NOT NULL DEFAULT 1,
    created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, CHECK((ddl IS NULL) = (deadline_ms IS NULL)));
    CREATE INDEX items_active_deadline ON items(status,deadline_ms,created_ms);
    CREATE TABLE settings (singleton INTEGER PRIMARY KEY CHECK(singleton=1), owner_id TEXT NOT NULL, times_json TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), version INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
    CREATE TABLE requests (message_key TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_ms INTEGER NOT NULL);
    CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at_ms INTEGER NOT NULL, action TEXT NOT NULL, item_id TEXT,
    qq_message_id TEXT, session_key TEXT, run_id TEXT, details_json TEXT NOT NULL);
    CREATE TABLE deliveries (slot_key TEXT PRIMARY KEY, slot_ms INTEGER NOT NULL, settings_version INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('prepared','delivered','failed','unknown','skipped')), item_ids_json TEXT NOT NULL,
    text TEXT NOT NULL, updated_ms INTEGER NOT NULL, cron_job_id TEXT);
    PRAGMA user_version=1;`);
  db.prepare('INSERT INTO settings VALUES(1,?,?,0,7,?)').run(OWNER, '["09:15"]', AT - 1000);
  for (const [i, status] of ['active', 'completed', 'void', 'expired'].entries()) {
    db.prepare('INSERT INTO items VALUES(?,?,?,?,?,?,?,?,?,?)').run('00000000000' + i, '旧库合成事项' + i, '内容' + i, '备注' + i,
      i ? null : '2020-01-01', i ? null : 1, status, i + 1, AT - 3000, AT - 2000);
  }
  db.prepare('INSERT INTO requests VALUES(?,?,?,?)').run('old-message', 'old-hash', '{"ok":true,"action":"pause"}', AT - 1000);
  db.prepare('INSERT INTO audit VALUES(1,?,?,?,?,?,?,?)').run(AT - 1000, 'pause', null, 'old-message', sessionKey, 'old-run', '{"legacy":true}');
  for (const [i, status] of ['prepared', 'delivered', 'failed', 'unknown', 'skipped'].entries()) {
    db.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?)').run('2026-12-0' + i + 'T09:15', AT - i * 86400000, 7, status, '["000000000000"]', '合成冻结正文' + i, AT - 1000, 'job-' + i);
  }
  const tables = ['settings', 'items', 'requests', 'audit', 'deliveries'];
  const before = Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({...row}))]));
  db.close();
  for (let attempt = 0; attempt < 2; attempt++) {
    const store = new ListStore({root, ownerId: OWNER, now: () => AT, defaultTimes: ['00:00']});
    try {
      assert.equal(store.file, file); assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2);
      assert.deepEqual(store.settings(), {ownerId: OWNER, times: ['09:15'], enabled: false, version: 7, timezone: 'Asia/Shanghai', format: DEFAULT_DIGEST_FORMAT});
      for (const table of tables) {
        const after = store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({...row}));
        if (table === 'settings') {assert.equal(after[0].format_json, null); delete after[0].format_json;}
        assert.deepEqual(after, before[table], table + ' preserved');
      }
      assert.equal(store.db.prepare("SELECT count(*) n FROM pragma_table_info('settings') WHERE name='format_json'").get().n, 1);
    } finally {store.close();}
  }
});

for (const source of ['sqlite', 'knowledgemap']) {
  test(`${source} tools persist and return partial format settings using only schedule permission`, async t => {
    t.mock.timers.enable({apis: ['Date'], now: AT});
    const root = temp(t), previous = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = root;
    t.after(() => {if (previous === undefined) delete process.env.OPENCLAW_STATE_DIR; else process.env.OPENCLAW_STATE_DIR = previous;});
    const config = withAccess({gateway: {port: 18890}}), permissions = config.channels['kurumi-qq'].accessControl.subjects[0].permissions;
    permissions['reminder-list.manage'] = false;
    const hooks = {}, factories = {}; let businessWrites = 0;
    const api = {config, registrationMode: 'full', pluginConfig: {backendRoot: fileURLToPath(new URL('../../', import.meta.url))},
      on: (name, fn) => hooks[name] = fn, registerTool: (factory, metadata) => factories[metadata.name] = factory, registerService() {}};
    if (source === 'sqlite') createReminderListPlugin().register(api);
    else registerRemoteList(api, sharedToolDeclarations, {clientFactory: () => ({allTasks: async () => [], request: async () => {businessWrites++; throw Error('format must stay local');}})});
    const ctx = {senderIsOwner: true, requesterSenderId: OWNER, messageChannel: 'kurumi-qq', sessionKey, sessionId: 'format-session',
      getRuntimeConfig: () => config, assertInvocationCurrent() {}};
    const create = name => factories[name].create(ctx), run = async (tool, args) => JSON.parse((await tool.execute('format-call', args)).content[0].text);
    const get = () => run(create('personal_reminder_list_get'), {});
    const schema = create('personal_reminder_list_manage').parameters;
    assert.ok(schema.properties.action.enum.includes('format')); assert.equal(schema.properties.format.additionalProperties, false);
    assert.equal(schema.properties.format.minProperties, 1); assert.equal(schema.properties.format.properties.fieldOrder.uniqueItems, true);
    assert.deepEqual((await get()).settings.format, DEFAULT_DIGEST_FORMAT);
    assert.equal(toolPermission('personal_reminder_list_manage', {action: 'format'}), 'reminder-list.schedule');
    const args = {action: 'format', format: custom};
    assert.equal((await run(create('personal_reminder_list_manage'), args)).ok, false, 'current inbound request is required');
    const input = event('提醒列表播报格式改成数字编号，隐藏ID，按DDL排序');
    assert.ok(listIntent(input.ctx, OWNER, {}, AT).actions.has('format'));
    hooks.reply_dispatch(input);
    const tool = create('personal_reminder_list_manage'), first = await run(tool, args);
    assert.equal(first.ok, true, JSON.stringify(first)); assert.deepEqual(first.settings.format, custom); assert.equal(first.settings.version, 2);
    assert.equal(Object.hasOwn(first, 'scheduleSync'), false, 'format never reconciles unchanged Cron times');
    assert.equal((await run(tool, args)).idempotent, true);
    assert.equal((await run(tool, {action: 'format', format: {numbering: 'dot'}})).ok, false);
    hooks.reply_dispatch(event('提醒列表播报编号改成点号', 'format-2'));
    const second = await run(create('personal_reminder_list_manage'), {action: 'format', format: {numbering: 'dot'}});
    assert.equal(second.ok, true); assert.deepEqual(second.settings.format, {...custom, numbering: 'dot'});
    assert.equal(second.settings.version, 3); assert.deepEqual((await get()).settings, second.settings);
    assert.equal((await run(tool, args)).ok, false, 'superseded tool cannot replay an old request');
    hooks.reply_dispatch(event('提醒列表播报格式改成数字编号', 'format-invalid'));
    assert.equal((await run(create('personal_reminder_list_manage'), {action: 'format', format: {numbering: 'roman'}})).ok, false);
    assert.equal((await get()).settings.version, 3, 'invalid settings never persist');
    permissions['reminder-list.schedule'] = false; permissions['reminder-list.manage'] = true;
    hooks.reply_dispatch(event('提醒列表播报编号改成字母', 'format-3'));
    const denied = await run(create('personal_reminder_list_manage'), {action: 'format', format: {numbering: 'alpha'}});
    assert.equal(denied.error.code, 'forbidden_context'); assert.equal((await get()).settings.version, 3);
    assert.equal(businessWrites, 0);
    const store = new ListStore({root, ownerId: OWNER, now: () => AT});
    try {
      assert.deepEqual(store.settings().format, second.settings.format);
      assert.equal(store.db.prepare("SELECT count(*) n FROM audit WHERE action='format'").get().n, 2);
      assert.equal(store.db.prepare('SELECT count(*) n FROM requests').get().n, 2);
      assert.equal(store.db.prepare('SELECT count(*) n FROM items').get().n, 0);
    } finally {store.close();}
  });
}

function noticeFixture(t, source) {
  const Store = source === 'sqlite' ? ListStore : ListControlStore;
  const {store, options} = fixture(t, Store);
  const fields = [
    {title: '合成无期事项', ddl: null, deadlineMs: null, content: '无期完整内容', note: '无期备注条件'},
    {title: '合成较晚事项', ddl: '2026-12-07', deadlineMs: Date.parse('2026-12-08T00:00:00+08:00'), content: '较晚完整内容', note: '较晚备注条件'},
    {title: '合成较早事项', ddl: '2026-12-06T09:30', deadlineMs: Date.parse('2026-12-06T09:30:00+08:00'), content: '较早完整内容', note: '较早备注条件'},
  ];
  const items = source === 'sqlite' ? fields.map(fields => store.addItem(fields, {}).item) : fields.map((fields, i) => ({...fields, id: 'km:' + (i + 1)}));
  manageList(store, {action: 'format', format: custom}, permit());
  let handler;
  const api = {config: withAccess({}), registerGatewayMethod(name, fn, access) {
    assert.equal(name, 'personal-reminder-list.compose'); assert.equal(access.scope, 'operator.admin'); handler = fn;
  }};
  const register = composeNotice => registerDigestNotice(api, {...options, openStore: opts => new Store(opts)},
    {now: options.now, composeNotice, ...(source === 'knowledgemap' ? {loadItems: async () => items} : {})});
  const run = async () => {
    let reply;
    await handler({params: {slot: '08:00'}, respond: (ok, result, error) => reply = {ok, result, error}});
    return reply;
  };
  return {store, options, Store, items, register, run};
}

for (const source of ['sqlite', 'knowledgemap']) {
  test(`${source} scheduled notices use persisted layout, keep facts out of model input and deduplicate replay`, async t => {
    const f = noticeFixture(t, source); let calls = 0;
    const opening = '到时间了，按自己的节奏看看吧。\n\n慢慢来。';
    f.register(async input => {
      calls++; input.check();
      assert.equal(input.deliveryKind, 'periodic');
      assert.deepEqual(input.request, {subjectId: OWNER, agentId: 'main', sessionKey, accountId: 'default', to: 'user:' + OWNER});
      assert.deepEqual(input.facts, {kind: 'scheduled_reminder_list_opening', at: AT - 5000, timezone: 'Asia/Shanghai', count: 3});
      assert.doesNotMatch(JSON.stringify(input), /合成较早事项|较晚完整内容|无期备注条件/);
      return {text: opening};
    });
    const reply = await f.run(); assert.equal(reply.ok, true);
    const expected = opening + '\n\n未完成：3项；快照：2026-12-05 08:00（Asia/Shanghai）\n'
      + '1、合成较早事项\n备注：较早备注条件\n内容：较早完整内容\nDDL：2026-12-06 09:30\n'
      + '2、合成较晚事项\n备注：较晚备注条件\n内容：较晚完整内容\nDDL：2026-12-07 当日结束\n'
      + '3、合成无期事项\n备注：无期备注条件\n内容：无期完整内容\nDDL：未设 DDL';
    assert.equal(reply.result.text, expected);
    assert.deepEqual((await f.run()).result, {}); assert.equal(calls, 1);
    assert.equal(f.store.db.prepare('SELECT text FROM deliveries').get().text, expected);
    const evidence = JSON.parse(f.store.db.prepare("SELECT details_json FROM audit WHERE action='notice.generated'").get().details_json);
    assert.equal(evidence.validation.multiline, true);
    // The fixed runner's stored snapshot uses the same persisted item blocks.
    assert.equal(formatDigest(f.items, AT, custom).split('\n').slice(2).join('\n'), expected.slice(expected.indexOf('1、合成较早事项')));
  });

  test(`${source} opening validation rejects empty/repeated facts even with hidden IDs and never retries`, async t => {
    for (const kind of ['empty', 'title', 'hidden-id']) await t.test(kind, async t => {
      const f = noticeFixture(t, source); let calls = 0;
      const text = kind === 'empty' ? '' : kind === 'title' ? '合成较早事项还在。' : '看看' + f.items[0].id;
      f.register(async () => {calls++; return {text};});
      const reply = await f.run(); assert.equal(reply.ok, false); assert.equal(reply.error.message, 'assistant_notice_generation_failed');
      assert.equal(reply.result, undefined); assert.deepEqual((await f.run()).result, {}); assert.equal(calls, 1);
      assert.deepEqual({...f.store.db.prepare('SELECT status,text FROM deliveries').get()}, {status: 'failed', text: ''});
      const evidence = JSON.parse(f.store.db.prepare("SELECT details_json FROM audit WHERE action='notice.generation_failed'").get().details_json);
      assert.equal(evidence.origin.rule, kind === 'empty' ? 'digest_opening_empty' : 'digest_opening_repeats_items');
    });
  });

  test(`${source} format changes during opening generation suppress stale output without reclaiming the slot`, async t => {
    const f = noticeFixture(t, source); let calls = 0;
    f.register(async () => {
      calls++;
      const concurrent = new f.Store(f.options);
      try {manageList(concurrent, {action: 'format', format: {numbering: 'alpha'}}, permit('format-race'));}
      finally {concurrent.close();}
      return {text: '到时间了，看看现在的待办吧。'};
    });
    const reply = await f.run(); assert.equal(reply.ok, true); assert.deepEqual(reply.result, {});
    assert.deepEqual({...f.store.db.prepare('SELECT status,text FROM deliveries').get()}, {status: 'skipped', text: ''});
    assert.equal(f.store.settings().format.numbering, 'alpha'); assert.deepEqual((await f.run()).result, {}); assert.equal(calls, 1);
  });
}

test('SQLite claimDigest freezes the persisted layout and leaves item facts unchanged', t => {
  const {store} = fixture(t);
  const item = store.addItem({title: sample.title, ddl: null, deadlineMs: null, content: sample.content, note: sample.note}, {}).item;
  const before = store.get().items;
  manageList(store, {action: 'format', format: custom}, permit());
  const digest = store.claimDigest('08:00');
  const expected = '提醒列表 · 2026-12-05 08:00（Asia/Shanghai）\n未完成 1 项：\n1、合成事项标题\n备注：完整备注条件\n内容：完整内容资料\nDDL：未设 DDL';
  assert.equal(digest.text, expected); assert.equal(digest.items[0].id, item.id);
  assert.equal(store.db.prepare('SELECT text FROM deliveries').get().text, expected);
  assert.deepEqual(store.get().items, before);
});

test('shared snapshot with a stale format version cannot claim a slot; remote fixed snapshot honors saved format', t => {
  const {store} = fixture(t, ListControlStore), oldVersion = store.settings().version;
  manageList(store, {action: 'format', format: custom}, permit());
  assert.equal(store.claimRemoteDigest('08:00', [sample], oldVersion), undefined);
  assert.equal(store.db.prepare('SELECT count(*) n FROM deliveries').get().n, 0);
  const digest = store.claimRemoteDigest('08:00', [sample], store.settings().version);
  assert.equal(digest.text, '提醒列表 · 2026-12-05 08:00（Asia/Shanghai）\n未完成 1 项：\n1、合成事项标题\n备注：完整备注条件\n内容：完整内容资料\nDDL：2026-12-06 当日结束');
});
