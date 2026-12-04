// Synthetic archives and host hooks only. No Wiki, model, QQ, or production I/O.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {maskUid, MAX_ACCOUNT_BYTES, parseAccountArchive, resolveSafeImportFile} from '../../plugins/kurumi-promilia/account.js';
import {createPromiliaPlugin} from '../../plugins/kurumi-promilia/index.js';
import confirmationPlugin from '../../plugins/personal-confirmation/dist/index.js';
import {confirmationBackendIds, recordConfirmationDelivery} from '../../packages/confirmation-core/dist/index.js';
import {toolPermission} from '../../packages/access-control/index.js';
import {context, memberRow, ownerPolicy} from '../access-control/fixtures.mjs';
import {digest} from '../../plugins/kurumi-promilia/store.js';
import {actor, setup} from './fixtures.mjs';

const UID = '12345678989', NEXT_UID = '98765432198';
const archive = (uid = UID) => ({
  format: 'yoyo-data', schema_version: 1, resource_version: '3217420', exported_at: '2026-12-01T12:00:00Z',
  account: {uid, level: 25, home_level: 2}, characters: [], items: [], gacha: [],
});
const desktop = (uid = UID) => ({
  ...archive(uid), accountHash: 'desktop-fingerprint', note: '星原',
  characters: [{id: 1, level: 2, rank: 1, star: 0, system_skill_levels: [2]}, {id: 2, level: 2, rank: 1, exp: 3, system_skill_levels: [2]}],
  items: [{guid: 's1', item_id: 'soul', lv: 2}, {guid: 'other', item_id: 'unknown'}],
  promilia: {
    home: {name: '示例家园', accountUid: uid}, exploration: [{id: 1}], readingHandbook: [1], rewardBoxes: {}, instances: [], materialsDungeons: [],
    loadouts: {characters: [{characterId: 1, soulEssenceId: 's1', ornamentIds: ['e1', null, 'bad', null, null]},
      {characterId: 2, soulEssenceId: 'other', ornamentIds: ['e1', null, null, null, null]}]},
    ornaments: [{guid: 'e1', id: 'equip', level: 2}, {guid: 'bad', id: 'unlisted'}],
    inventory: [{itemid: 100, itemnum: 0}, {itemid: 200, itemnum: 7}, {itemid: 300}, {itemid: 400, itemnum: 8}],
    currencies: [{attr_id: 2, attr_val: 9}], petIndividuals: [{guid: 'p1', config_id: 1, lv: 2}],
    coverage: {inventoryContainers: {petEggs: {status: 'unobserved'}}}, petEggs: [], daily: [],
  },
});
const parse = value => parseAccountArchive(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promilia-account-files-'));
  const importRoot = path.join(root, 'qq-inbox');
  fs.mkdirSync(path.join(importRoot, '2026-12-05'), {recursive: true});
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const h = setup(t, {...options, config: {importRoot, ...options.config}});
  const write = (name, document) => {
    const file = path.join('2026-12-05', name);
    fs.writeFileSync(path.join(importRoot, file), typeof document === 'string' ? document : JSON.stringify(document));
    return file;
  };
  return {...h, importRoot, write, run: (action, args = {}, options = {}) => h.service.query({action, ...args}, {actor, ...options})};
}

test('validates yoyo-data v1 and preserves revisions, unknown keys and exact numeric values', () => {
  const minimal = {format: 'yoyo-data', schema_version: 1, account: {uid: 123}, characters: [], items: [], gacha: []};
  assert.equal(parse(minimal).doc.account.uid, '123');
  assert.equal(maskUid('1234'), '****');
  assert.equal(maskUid(UID), '12*******89');
  assert.equal(parse(archive('000000000000000000000001')).doc.account.uid, '000000000000000000000001');
  const full = JSON.stringify(desktop()).replace(/}$/, ',"desktopCounter":90071992547409931}');
  const parsed = parse(full);
  assert.deepEqual(parsed.skippedSections, ['promilia.daily']);
  assert.equal(parsed.doc.promilia.home.name, '示例家园');
  assert.equal(parsed.doc.accountHash, 'desktop-fingerprint');
  assert.match(parsed.archive, /"desktopCounter":90071992547409931/u);
  assert(!Object.hasOwn(parsed.doc.promilia, 'daily'));
  for (const document of [{...minimal, format: 'other'}, {...minimal, schema_version: '1'}, {...minimal, schema_version: 2},
    {...minimal, characters: {}}, {...minimal, items: null}, {...minimal, gacha: undefined}, {...minimal, account: {}},
    ...['000', '-4', '1\n', '1e3', '1'.repeat(25), 0, -10, 1.5, Number.MAX_SAFE_INTEGER + 1].map(uid => ({...minimal, account: {uid}}))]) {
    assert.throws(() => parse(document), {code: 'account_invalid_archive'});
  }
  for (const invalid of ['"__proto__":{}', '"nested":{"prototype":0}', '"nested":{"constructor":{}}', '"overflow":1e999',
    '"deep":' + '['.repeat(33) + '1' + ']'.repeat(33)]) {
    assert.throws(() => parse(JSON.stringify(minimal).replace(/}$/, ',' + invalid + '}')), {code: 'account_invalid_archive'});
  }
  assert.throws(() => parse('{'), {code: 'account_invalid_json'});
  assert.throws(() => parseAccountArchive(Buffer.from([0xff])), {code: 'account_invalid_json'});
  assert.throws(() => parseAccountArchive(Buffer.alloc(MAX_ACCOUNT_BYTES + 1)), {code: 'account_file_too_large'});
  const exact = Buffer.alloc(MAX_ACCOUNT_BYTES, ' ');
  exact.write(JSON.stringify(minimal));
  assert.equal(parseAccountArchive(exact).doc.account.uid, '123');
});

test('only bounded regular JSON files in the configured staging root are readable', async t => {
  const h = fixture(t), file = h.write('archive.json', archive());
  const absolute = path.join(h.importRoot, file);
  assert.equal(resolveSafeImportFile(h.importRoot, file), absolute);
  assert.equal(resolveSafeImportFile(h.importRoot, absolute), absolute);
  const outside = path.join(h.root, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify(archive()));
  fs.symlinkSync(absolute, path.join(h.importRoot, 'follow.json'));
  fs.symlinkSync(path.dirname(absolute), path.join(h.importRoot, 'follow-dir'));
  fs.mkdirSync(path.join(h.importRoot, 'folder.json'));
  const bigFile = path.join(h.importRoot, h.write('large.json', ''));
  fs.truncateSync(bigFile, MAX_ACCOUNT_BYTES + 1);
  for (const bad of [outside, '../outside.json', '2026-12-05/../ignored.json', 'follow.json', 'follow-dir/archive.json', 'folder.json', file + '/',
    h.write('archive.txt', archive()), path.join(h.importRoot + '-copy', 'file.json')]) {
    await assert.rejects(h.run('account_import_preview', {importFile: bad}), {code: 'account_invalid_import_file'});
  }
  await assert.rejects(h.run('account_import_preview', {importFile: bigFile}), {code: 'account_file_too_large'});
  const disabled = setup(t);
  await assert.rejects(disabled.service.query({action: 'account_import', importFile: file}, {actor}), {code: 'account_import_disabled'});
  assert.throws(() => resolveSafeImportFile(undefined, file), {code: 'account_import_disabled'});
});

test('archive preview, import, query, diff, retries, restart and file export preserve privacy and coverage', async t => {
  const h = fixture(t), first = desktop();
  const importFile = h.write('first.json', first);
  const preview = await h.run('account_import_preview', {importFile, revealUid: true});
  assert.equal(preview.requiresConfirmation, false);
  assert.deepEqual(preview.skippedSections, ['promilia.daily']);
  assert.equal(preview.summary.coverage.unobserved.includes('promilia.petEggs'), true);
  assert.equal(preview.summary.sectionCounts['promilia.petEggs'], null);
  assert(!JSON.stringify(preview).includes(UID));
  await assert.rejects(h.run('account_summary'), {code: 'account_not_found'});
  await assert.rejects(h.run('account_clear'), {code: 'account_not_found'});
  const params = {importFile, requestKey: 'initial', revealUid: true};
  const imported = await h.run('account_import', params);
  assert.equal(imported.status, 'imported');
  assert.equal(imported.diff, null);
  assert(!JSON.stringify(imported).includes(UID));
  assert.deepEqual(await h.run('account_import', params), imported);
  await assert.rejects(h.run('account_import', {...params, importFile: 'missing.json'}), {code: 'idempotency_conflict'});
  const summary = await h.run('account_summary');
  assert.equal(summary.uidMasked, maskUid(UID));
  assert.equal(summary.sectionCounts.characters, 2);
  assert(summary.availableSections.includes('promilia.home'));
  assert(summary.extraSections.includes('accountHash'));
  assert.equal((await h.run('account_summary', {revealUid: true})).uid, UID);
  assert.equal((await h.run('account_query', {section: 'account'})).value.uid, maskUid(UID));
  assert.equal((await h.run('account_query', {section: 'account', path: '/uid', revealUid: true})).text, UID);
  assert.equal((await h.run('account_query', {section: 'promilia.home', revealUid: true})).value.accountUid, maskUid(UID));
  assert.equal((await h.run('account_query', {section: 'promilia.petEggs'})).observed, false);
  await assert.rejects(h.run('account_query', {section: 'promilia.daily'}), {code: 'account_section_unobserved'});
  await assert.rejects(h.run('account_summary', {}, {actor: {...actor, key: 'qq:user:987654'}}), {code: 'account_not_found'});
  const selection = {section: 'characters', fields: ['/id'], where: [{path: '/level', op: 'gte', value: 2}], limit: 1};
  const page = await h.run('account_query', selection);
  assert.deepEqual(page.items, [{'/id': 1}]);
  assert.deepEqual((await h.run('account_query', {...selection, cursor: page.nextCursor})).items, [{'/id': 2}]);
  const next = {...first, note: '更新', characters: [...first.characters, {id: 3, level: 1}]};
  const nextText = JSON.stringify(next).replace(/}$/, ',"desktopCounter":90071992547409931}');
  const update = await h.run('account_import', {importFile: h.write('same.json', nextText)});
  assert.equal(update.status, 'imported');
  assert.equal(update.diff.uidChanged, false);
  assert.deepEqual(update.diff.sections.find(row => row.section === 'characters'), {section: 'characters', before: 2, after: 3, change: 'changed'});
  await assert.rejects(h.run('account_query', {...selection, cursor: page.nextCursor}), {code: 'snapshot_changed'});
  await h.service.stop();
  const reopened = new h.service.constructor(h.config, {client: h.client});
  t.after(() => reopened.stop());
  assert.equal((await reopened.query({action: 'account_summary'}, {actor})).sectionCounts.characters, 3);
  const receipt = await reopened.query({action: 'account_export', revealUid: true}, {actor});
  assert(!JSON.stringify(receipt).includes(UID));
  assert.equal(receipt.filePath, path.join(h.config.planRoot, 'exports', receipt.fileName));
  const raw = fs.readFileSync(receipt.filePath, 'utf8');
  assert.equal(receipt.bytes, Buffer.byteLength(raw));
  assert.equal(receipt.sha256, digest(raw));
  assert.equal(fs.statSync(path.dirname(receipt.filePath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(receipt.filePath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(h.config.planRoot, 'accounts.sqlite')).mode & 0o777, 0o600);
  assert.equal(reopened.accounts.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(reopened.accounts.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  assert.equal(parse(raw).doc.account.uid, UID);
  assert.deepEqual(parse(raw).doc.promilia.materialsDungeons, []);
  assert.deepEqual(parse(raw).doc.promilia.home, next.promilia.home);
  assert.match(raw, /"desktopCounter":90071992547409931/u);
});

function register(t, service) {
  const policy = ownerPolicy('100001');
  policy.subjects.push(memberRow());
  const config = {channels: {'kurumi-qq': {ownerId: '100001', accessControl: policy}}};
  const tools = [], services = [], hooks = new Map();
  const api = {config, pluginConfig: {}, registerTool: tool => tools.push(tool), registerService: entry => services.push(entry),
    on: (name, fn) => hooks.set(name, [...hooks.get(name) ?? [], fn]), logger: {info() {}, warn() {}}};
  createPromiliaPlugin({serviceFactory: () => service}).register(api);
  confirmationPlugin.register(api);
  const registered = services.find(entry => entry.id === 'kurumi-promilia');
  registered.start();
  t.after(() => registered.stop());
  const ownerContext = {...context(policy.subjects[0]), getRuntimeConfig: () => config};
  const wiki = tools[0].create(ownerContext), confirmation = tools[1].create(ownerContext);
  const selectTurn = (id, text) => {
    const ctx = {...ownerContext, senderId: '100001', channel: 'kurumi-qq', trigger: 'user', runId: id, toolAuthority: {allows: () => true, assertActive() {}}};
    for (const hook of hooks.get('reply_dispatch')) hook({ctx: {ChatType: 'direct', OriginatingChannel: 'kurumi-qq', OriginatingTo: 'user:100001',
      CommandAuthorized: true, MessageSid: id, SessionKey: ctx.sessionKey, SenderId: ctx.senderId, RawBody: text, Timestamp: Date.now()}});
    assert(hooks.get('before_prompt_build').map(hook => hook({}, ctx)).some(value => value?.prependContext.includes('promilia_account')));
    return ctx;
  };
  const perform = async (wikiArgs, ctx = undefined, viaDispatch = false) => {
    const toolCallId = 'wiki', toolName = viaDispatch ? 'dispatch_action' : 'kurumi_promilia';
    if (ctx) for (const hook of hooks.get('before_tool_call')) hook({toolName, toolCallId, params: {id: 'kurumi_promilia'}}, ctx);
    const result = await wiki.execute(toolCallId, wikiArgs);
    const wrapped = viaDispatch ? {tool: {name: 'kurumi_promilia'}, result} : result;
    if (ctx) for (const hook of hooks.get('after_tool_call')) hook({toolName, toolCallId, result: wrapped}, ctx);
    const output = result.content[0].text;
    return JSON.parse(output.startsWith('{') ? output : output.split('\n').find(line => line.startsWith('{')));
  };
  const deliver = (ctx, proposal) => {
    const event = {sessionKey: ctx.sessionKey, runId: ctx.runId, channel: 'kurumi-qq', kind: 'final', payload: {text: '请确认'}};
    const reply = hooks.get('reply_payload_sending').map(hook => hook(event)).find(Boolean);
    for (const fact of proposal.presentationFacts) assert(reply.payload.text.includes(fact));
    recordConfirmationDelivery({accountId: 'default', conversationId: 'user:100001', sourceMessageId: ctx.runId, messageId: ctx.runId + '-reply', text: reply.payload.text});
  };
  const confirm = async (ctx, proposal) => {
    const params = {action: 'confirm', domain: 'promilia_account', proposalId: proposal.proposalId, payloadHash: proposal.payloadHash};
    for (const hook of hooks.get('before_tool_call')) hook({toolName: 'personal_confirmation', toolCallId: 'confirm', params}, ctx);
    return (await confirmation.execute('confirm', params)).details;
  };
  return {policy, config, tools, ownerContext, confirmation, selectTurn, perform, deliver, confirm};
}

test('trusted tool registration confirms a frozen UID switch and clear, and scopes retries to the owner and action', async t => {
  const h = fixture(t, {dependencies: {clock: Date.now}}), p = register(t, h.service);
  assert(confirmationBackendIds().includes('kurumi-promilia-account'));
  assert(p.confirmation.parameters.properties.domain.enum.includes('promilia_account'));
  const original = h.write('original.json', desktop()), incoming = h.write('incoming.json', desktop(NEXT_UID));
  assert.equal((await p.perform({action: 'account_import', importFile: original})).status, 'imported');
  const plan = {name: '隔离方案', kind: 'trial', payload: {level: 42}, requestKey: 'plan'};
  const planId = (await p.perform({action: 'plan_save', plan})).id;
  const planPath = path.join(h.config.planRoot, 'plans.sqlite');
  const beforePlan = fs.readFileSync(planPath + '-wal');
  const preview = await p.perform({action: 'account_import_preview', importFile: incoming});
  assert.equal(preview.requiresConfirmation, true);

  const switchTurn = p.selectTurn('switch', '替换星原档案');
  const proposal = await p.perform({action: 'account_import', importFile: incoming, requestKey: 'switch'}, switchTurn, true);
  assert.equal(proposal.status, 'confirmation_required');
  assert(!JSON.stringify(proposal).includes(UID));
  assert(!JSON.stringify(proposal).includes(NEXT_UID));
  assert.deepEqual(await p.perform({action: 'account_import', importFile: incoming, requestKey: 'switch'}), proposal);
  const commit = {action: 'account_import', proposalId: proposal.proposalId};
  assert.equal((await p.perform(commit)).error.code, 'approval_required');
  p.deliver(switchTurn, proposal);
  assert.equal((await p.confirm(switchTurn, proposal)).ok, false);
  h.write('incoming.json', archive('99999123456'));
  const confirmation = await p.confirm(p.selectTurn('switch-confirmed', '确认'), proposal);
  assert.equal(confirmation.ok, true);
  assert.match(confirmation.next, /account_import/u);
  assert.equal((await p.perform({...commit, action: 'account_clear'})).error.code, 'invalid_proposal');
  const switched = await p.perform(commit);
  assert.equal(switched.status, 'imported');
  assert.equal(switched.summary.uidMasked, maskUid(NEXT_UID));
  assert.deepEqual(await p.perform(commit), switched);
  assert.equal(h.service.accounts.db.prepare('SELECT COUNT(*) AS n FROM approval_grants WHERE status=?').get('consumed').n, 1);

  const stale = await p.perform({action: 'account_clear'});
  assert.equal(stale.status, 'confirmation_required');
  await p.perform({action: 'account_import', importFile: h.write('refresh.json', archive(NEXT_UID))});
  assert.equal((await p.perform({action: 'account_clear', proposalId: stale.proposalId})).error.code, 'account_snapshot_changed');
  const clearTurn = p.selectTurn('clear', '清空星原档案');
  const clear = await p.perform({action: 'account_clear'}, clearTurn);
  const clearCommit = {action: 'account_clear', proposalId: clear.proposalId};
  assert.equal((await p.perform(clearCommit)).error.code, 'approval_required');
  p.deliver(clearTurn, clear);
  assert.equal((await p.confirm(p.selectTurn('clear-confirmed', '确认'), clear)).ok, true);
  const cleared = await p.perform(clearCommit);
  assert.equal(cleared.status, 'cleared');
  assert.deepEqual(await p.perform(clearCommit), cleared);
  assert.equal((await p.perform({action: 'account_clear'})).error.code, 'account_not_found');
  assert.equal((await p.perform({action: 'plan_get', planId})).value.payload.level, 42);
  assert.deepEqual(fs.readFileSync(planPath + '-wal'), beforePlan);
  assert.equal(h.service.accounts.db.prepare('SELECT COUNT(*) AS n FROM account_proposals WHERE archive IS NOT NULL').get().n, 0);
});

test('account permissions deny members and unauthorized owners, including indirect calculation access', async t => {
  const h = fixture(t), p = register(t, h.service);
  const member = p.tools[0].create(context(p.policy.subjects[1]));
  const calls = {account_summary: {}, account_query: {section: 'account'}, account_export: {}, account_import_preview: {importFile: 'x.json'},
    account_import: {importFile: 'x.json'}, account_clear: {}, calculate: {operation: 'hero_stats', useAccount: true, input: {heroId: '1'}}};
  for (const [action, args] of Object.entries(calls)) {
    assert.equal(JSON.parse((await member.execute('member', {action, ...args})).content[0].text).error.code, 'access_denied');
  }
  const permissions = p.policy.subjects[0].permissions;
  permissions['promilia.account.manage'] = false;
  assert.equal((await p.perform({action: 'account_import', importFile: 'invalid.json'})).error.code, 'access_denied');
  for (const [action, permission] of [['list', 'read'], ['preview', 'read'], ['confirm', 'manage']]) {
    assert.equal(toolPermission('personal_confirmation', {action, domain: 'promilia_account'}), 'promilia.account.' + permission);
  }
  const stored = h.service.accounts.putResult('qq:user:100001', {private: 'grounded'});
  permissions['promilia.account.read'] = false;
  assert.equal((await p.perform({action: 'account_summary'})).error.code, 'access_denied');
  assert.equal((await p.perform({action: 'calculate', ...calls.calculate})).error.code, 'access_denied');
  assert.equal((await p.perform({action: 'result', resultId: stored})).error.code, 'access_denied');
  assert.equal((await p.perform({action: 'schema', resultId: stored})).error.code, 'access_denied');
  const deniedConfirmation = p.tools[1].create(context(p.policy.subjects[1]));
  await assert.rejects(deniedConfirmation.execute('member', {action: 'list', domain: 'promilia_account'}), {code: 'capability_not_allowed'});
});

function numericFixtures() {
  const skill = {id: 'skill', kind: '星鸣技', levels: [1, 2, 3].map(level => ({level, description: '造成' + level * 100 + '%攻击力的火属性伤害。'}))};
  const hero = id => ({id, skills: [skill], numeric: {id, maxLevel: 2, skills: [{id: skill.id}],
    ranks: [{rank: 1, levelLimit: 1, attributes: {}, runes: []}]}});
  const heroModel = {profession: 'p', base: [{'1': 100}, {'1': 200}], favorability: [], grades: []};
  const production = {profiles: [{id: 'labor', field: 'speed', mode: 'time', buffId: '1', conditions: {}, laborIds: ['1']},
    {id: 'ranch', field: 'PastureTimeReduct', mode: 'time', buffId: '1', conditions: {'2033': '53'}, laborIds: ['9']}],
    buffs: {'1': {type: 2, algorithm: 3}, '2004': {type: 2, algorithm: 3}}, scores: [{id: 1, speed: 1000}], limits: {productionSeconds: 10},
    technology: [{id: 'tech', requiredPlayerLevel: 26, effects: []}], worldBuildings: [], talents: []};
  const rank = {rank: 1, levelLimit: 1, runes: [{slot: 1, itemId: '100', name: 'observed-zero', costs: [
    {kind: '3', id: '300', name: 'missing-quantity', quantity: 2}, {kind: '3', id: '500', name: 'missing-row', quantity: 3},
  ]}]};
  const progression = {catalog: {hero: [{id: '1', levels: [12, 0], ranks: [rank]}, {id: '2', levels: [5, 0], ranks: [rank], maxGrade: 6}]},
    heroGoldPerExp: 1, expItems: [{id: '200', experience: 4}], farms: [], recipes: {}, periodic: {}, staminaSeconds: 300, staminaSources: [],
    ranch: {homeLevels: [{level: 1, slots: 1}, {level: 2, slots: 3}], caretakers: [], pets: [], technology: [], production},
    homeCollection: {facilities: [], workers: [], technology: [], world: [], production}};
  return {
    'hero:1': hero('1'), 'hero:2': hero('2'),
    'pet:1': {numeric: {maxLevel: 6, attributes: []}, petAttributeModel: {petId: '1', extraAttributes: []}, petProgress: {pulse: {stages: []}}},
    'hero-loadout': {heroes: {'1': heroModel, '2': heroModel},
      attributes: [{id: '1', name: '攻击', groupType: 1}], entries: {}, display: {splitIds: []},
      souls: [{id: 'soul', name: '灵子', ranks: [{rank: 1, levelLimit: 2, bonus: {}}], grades: [], attributes: [{id: '1', values: [10, 20]}]}],
      equipment: [{id: 'equip', name: '装备', slot: 1, maxLevel: 2, maxStar: 1, quality: [{grade: 1, multiplier: 1}], main: [], entries: []}]},
    'pet-attribute-model': {attributes: [], sixDimensions: [], factors: [], favorability: [{level: 1, effect: 0}], crownBands: []},
    'progression-planner': progression, 'pet-production': production, 'grade-rules': {gb: [], HQ: {}},
    'damage-rules': {YH: {MV: 1000, pO: 10000}, To: []},
  };
}

function numericFixture(t) {
  const h = fixture(t), sources = numericFixtures();
  h.service.target = async spec => {
    const key = spec.resource ?? spec.module + ':' + spec.id, data = sources[key];
    assert(data, 'Missing synthetic model ' + key);
    return {data, url: 'https://promilia.wiki/' + key, sourceKey: key, hash: digest(data), stale: false, retrievedAt: 'synthetic', checkedAt: 'synthetic'};
  };
  const compute = async (operation, input, useAccount) => {
    const params = {operation, ...(Array.isArray(input) ? {batch: input} : {input}), ...(useAccount === undefined ? {} : {useAccount})};
    const {resultId} = await h.run('calculate', params);
    const store = useAccount ? h.service.accounts : h.service.plans;
    return {record: store.getResult(actor.key, resultId), resultId};
  };
  return {...h, compute};
}

test('hero, skill and battle calculations distinguish observed fields, support rules and explicit overrides', async t => {
  const h = numericFixture(t);
  await assert.rejects(h.compute('hero_stats', {heroId: '1'}, true), {code: 'account_not_found'});
  const {record: before} = await h.compute('hero_stats', {heroId: '1'});
  await h.run('account_import', {importFile: h.write('stats.json', desktop())});
  const {record: baseline} = await h.compute('hero_stats', {heroId: '1'}, false);
  assert.deepEqual(baseline, before);
  assert.equal(baseline.nature, 'hypothetical-private-calculation');
  assert.equal(baseline.accountSnapshot, undefined);
  const {record: grounded, resultId} = await h.compute('hero_stats', {heroId: '1', config: {level: 1}}, true);
  assert.equal(grounded.nature, 'account-grounded-calculation');
  assert.equal(grounded.modelVersion, baseline.modelVersion);
  assert.equal(grounded.input.config.level, 1);
  assert.equal(grounded.input.config.soul.id, 'soul');
  assert.equal(grounded.input.config.soul.level, 2);
  assert.deepEqual(grounded.input.config.equipment.map(row => row.id), ['equip', '', '', '', '']);
  assert.equal(grounded.accountSnapshot.uidMasked, maskUid(UID));
  assert.equal(grounded.accountSnapshot.resourceVersion, '3217420');
  assert.equal(grounded.accountSnapshot.exportedAt, '2026-12-01T12:00:00Z');
  assert.deepEqual(grounded.accountSnapshot.overriddenByInput, ['/input/config/level']);
  assert(grounded.accountSnapshot.appliedFields.includes('/input/config/grade'));
  assert(!JSON.stringify(grounded).includes(UID));
  assert.throws(() => h.service.plans.getResult(actor.key, resultId), {code: 'result_not_found'});
  assert.equal((await h.run('result', {resultId, path: '/input/config/level'})).value, 1);
  await assert.rejects(h.compute('hero_stats', {$result: resultId, path: '/input'}, false), {code: 'account_result_requires_opt_in'});
  const {record: batch} = await h.compute('hero_stats', [{heroId: '2'}, {heroId: '1', config: {soul: {id: ''}}}], true);
  assert.equal(batch.items[0].input.config.level, 2);
  assert(batch.accountSnapshot.unobservedFields.includes('/items/0/input/config/grade'));
  assert(batch.accountSnapshot.unobservedFields.includes('/items/0/input/config/soul'));
  assert(batch.accountSnapshot.overriddenByInput.includes('/items/1/input/config/soul'));

  const {record: skills} = await h.compute('skills', {heroId: '1'}, true);
  assert.deepEqual(skills.input.skillLevels, {skill: 2});
  assert.deepEqual(skills.output.effectiveLevels, {skill: 2});
  const {record: battle} = await h.compute('battle', {members: [{heroId: '1'}, {heroId: '2', skillLevels: {skill: 1}}]}, true);
  assert.deepEqual(battle.output.memberSkillLevels.map(row => row.base), [{skill: 2}, {skill: 1}]);
  assert.equal(battle.input.members[0].config.equipment[0].id, 'equip');
  assert(battle.input.members[1].config.equipment.every(row => row.id === ''));
  assert(battle.accountSnapshot.overriddenByInput.includes('/input/members/1/skillLevels/skill'));
  assert(!battle.accountSnapshot.appliedFields.includes('/input/members/1/config/equipment'));
});

test('pet grounding selects a matching individual, bounds ambiguity and never applies an unobserved level', async t => {
  const h = numericFixture(t), doc = desktop();
  const importData = () => h.run('account_import', {importFile: h.write('pets.json', doc)});
  await importData();
  assert.equal((await h.compute('pet_stats', {petId: '1'}, true)).record.input.config.level, 2);
  doc.promilia.petIndividuals.push(...Array.from({length: 10}, (_, index) => ({guid: 'alt-' + index, pet_id: '1', level: 3})));
  await importData();
  await assert.rejects(h.compute('pet_stats', {petId: '1'}, true), error => {
    assert.equal(error.code, 'account_pet_ambiguous');
    assert.equal(error.detail.candidates.length, 8);
    assert.deepEqual(error.detail.candidates[0], {guid: 'p1', level: 2});
    return true;
  });
  await assert.rejects(h.compute('pet_stats', {petId: '1', petGuid: 'not-found'}, true), {code: 'account_pet_not_found'});
  const {record: selected} = await h.compute('pet_stats', {petId: '1', petGuid: 'alt-0'}, true);
  assert.equal(selected.input.config.level, 3);
  const {record: override} = await h.compute('pet_stats', {petId: '1', petGuid: 'alt-0', config: {level: 4}}, true);
  assert.equal(override.input.config.level, 4);
  assert(override.accountSnapshot.overriddenByInput.includes('/input/config/level'));
  doc.promilia.coverage.petIndividuals = {status: 'unobserved'};
  await importData();
  const {record: unknown} = await h.compute('pet_stats', {petId: '1'}, true);
  assert.deepEqual(unknown.accountSnapshot.unobservedFields, ['/input/config/level']);
  assert.deepEqual(unknown.accountSnapshot.appliedFields, []);
});

test('progression keeps observed zero, explicit inventory and unknown quantities distinct', async t => {
  const h = numericFixture(t);
  await h.run('account_import', {importFile: h.write('materials.json', desktop())});
  const input = {targets: [{module: 'hero', id: '1', level: 2}, {module: 'hero', id: '2', level: 2, currentExp: 1, currentStar: 1}],
    inventory: {'3:200': 2}, config: {playerLevel: 27}};
  const {record} = await h.compute('progression', input, true);
  assert.deepEqual(record.input.inventory, {'1:2': 9, '3:100': 0, '3:200': 2, '3:400': 8});
  assert.equal(record.input.targets[0].currentLevel, 2);
  assert.equal(record.input.targets[0].currentStar, 0);
  assert.equal(record.input.targets[1].currentExp, 1);
  assert.equal(record.input.config.playerLevel, 27);
  const owned = Object.fromEntries(record.output.budget.rows.map(row => [row.key, row.owned]));
  assert.equal(owned['3:100'], 0);
  assert.equal(owned['3:300'], null);
  assert.equal(owned['3:500'], null);
  for (const unknown of ['/input/targets/0/currentExp', '/input/targets/1/currentStar', '/input/inventory/3:300', '/input/inventory/3:500']) {
    assert(record.accountSnapshot.unobservedFields.includes(unknown));
  }
  for (const overridden of ['/input/targets/1/currentExp', '/input/config/playerLevel', '/input/inventory/3:200']) {
    assert(record.accountSnapshot.overriddenByInput.includes(overridden));
  }
});

test('ranch, collection and production use observed player level and only supported home levels', async t => {
  const h = numericFixture(t), doc = desktop();
  const importData = () => h.run('account_import', {importFile: h.write('home.json', doc)});
  await importData();
  const {record: ranch} = await h.compute('ranch', {needs: {}}, true);
  assert.equal(ranch.input.playerLevel, 25);
  assert.equal(ranch.input.config.homeLevel, 2);
  assert.equal(ranch.output.slots, 3);
  const {record: collection} = await h.compute('collection', {needs: {}}, true);
  assert.equal(collection.input.playerLevel, 25);
  const {record: production} = await h.compute('production', {profileId: 'labor', technologyIds: ['tech']}, true);
  assert.equal(production.input.playerLevel, 25);
  assert.equal(production.output.locked.length, 1);
  const {record: override} = await h.compute('production', {profileId: 'labor', technologyIds: ['tech'], playerLevel: 27}, true);
  assert.deepEqual(override.accountSnapshot.overriddenByInput, ['/input/playerLevel']);
  assert.equal(override.output.locked.length, 0);
  doc.account.home_level = 99;
  await importData();
  const {record: unknown} = await h.compute('ranch', {needs: {}}, true);
  assert(unknown.accountSnapshot.unobservedFields.includes('/input/config/homeLevel'));
  assert.equal(unknown.input.config.homeLevel, undefined);
});
