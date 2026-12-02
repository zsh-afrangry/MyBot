import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {PromiliaError, MODULES} from '../../plugins/kurumi-promilia/policy.js';
import {PromiliaService} from '../../plugins/kurumi-promilia/service.js';
import {PlanStore} from '../../plugins/kurumi-promilia/store.js';
import {setup, actor} from './fixtures.mjs';
test('progressive module discovery, exact field query and associated IDs for all 16 modules', async t => {
  const {service, calls} = setup(t);
  assert.equal((await service.query({action: 'discover'})).modules.length, 16); assert.equal(calls.length, 0);
  for (const module of Object.keys(MODULES)) {
    const search = await service.query({action: 'search', module, query: '星原甲'});
    assert.equal(search.resolution.status, 'unique_exact_title'); assert.equal(search.items[0].id, '1');
    const target = {module, id: search.items[0].id};
    const schema = await service.query({action: 'schema', target}); assert(schema.structure.fields.some(row => row.key === 'numeric'));
    const result = await service.query({action: 'read', target, path: '/numeric', fields: ['/attack']}); assert.equal(result.value['/attack'], 12.25);
    assert.equal(result.sources[0].url, `https://promilia.wiki/${module}/1`); assert.equal(result.sources[0].stale, false);
    const link = await service.query({action: 'read', target, path: '/relations', fields: ['/href']}); assert.equal(link.items[0]['/href'], '/pet/1');
    assert(!JSON.stringify(schema).includes('private-media'));
  }
  assert.equal(calls.length, 32); // one catalog/detail per module, reused by each projection
});
test('ambiguity and empty queries preserve candidate/coverage boundaries; nested filters are exact', async t => {
  const {service} = setup(t);
  const ambiguous = await service.query({action: 'search', query: '重名'}); assert.equal(ambiguous.total, 16); assert.equal(ambiguous.resolution.status, 'candidates');
  const none = await service.query({action: 'search', query: 'not-a-real-alias'}); assert.equal(none.total, 0); assert.equal(none.resolution.status, 'no_match');
  const fire = await service.query({action: 'search', module: 'pet', where: [{path: '/facets/元素', op: 'contains', value: '火'}]});
  assert.equal(fire.total, 1); assert.equal(fire.items[0].id, '1');
  await assert.rejects(service.query({action: 'read', target: {module: 'hero', id: 'nonexistent'}}), {code: 'entity_not_in_catalog'});
  await assert.rejects(service.query({action: 'read', target: {module: 'hero', id: '1'}, path: '/missing'}), {code: 'missing_field'});
});
test('cross-module search uses its independent upstream schema and refuses changed or forged indexes', async t => {
  const h = setup(t);
  assert.equal(h.data.search.schemaVersion, 'azpr-search/3');
  const found = await h.service.query({action: 'search', query: '星原甲', where: [{path: '/module', op: 'eq', value: 'hero'}]});
  assert.equal(found.items.length, 1); assert.equal(found.items[0].module, 'hero'); assert.equal(found.items[0].id, '1');
  for (const schemaVersion of ['azpr-content/2', 'azpr-search/4']) assert.throws(() => h.service.validate('search', {}, {...h.data.search, schemaVersion}), {code: 'schema_changed'});
  for (const change of [{module: 'private'}, {detailUrl: '/other'}, {id: '../escape'}]) {
    assert.throws(() => h.service.validate('search', {}, {...h.data.search, items: [{...h.data.search.items[0], ...change}]}));
  }
  assert.throws(() => h.service.validate('search', {}, {...h.data.search, items: [h.data.search.items[0], h.data.search.items[0]]}), {code: 'invalid_response'});
});
test('pagination binds the query and source snapshot; conditional 304 retains original retrieval date', async t => {
  let notModified = false;
  const rawSha256 = 'a'.repeat(64);
  const h = setup(t, {read: async (kind, params, opts, data) => notModified ? {status: 304} : {status: 200, data: data.catalogs[params.module], rawSha256, etag: '"etag"'}});
  const first = await h.service.query({action: 'search', module: 'hero', limit: 1}); assert(first.nextCursor);
  const second = await h.service.query({action: 'search', module: 'hero', limit: 1, cursor: first.nextCursor}); assert.equal(second.offset, 1);
  await assert.rejects(h.service.query({action: 'search', module: 'pet', cursor: first.nextCursor}), {code: 'invalid_cursor'});
  h.advance(7 * 3600000); notModified = true;
  const rechecked = await h.service.query({action: 'search', module: 'hero'});
  assert.equal(rechecked.sources[0].retrievedAt, first.sources[0].retrievedAt); assert.notEqual(rechecked.sources[0].checkedAt, first.sources[0].checkedAt);
  assert.equal(rechecked.sources[0].sourceKey, first.sources[0].sourceKey); assert.equal(rechecked.sources[0].rawSha256, rawSha256);
  assert.equal(h.calls.at(-1).opts.validators.etag, '"etag"');
  h.advance(7 * 3600000); notModified = false; h.data.catalogs.hero.items.push({...h.data.catalogs.hero.items[0], id: '4', title: 'new', detailUrl: '/content/v2/details/hero/4.json.gz'}); h.data.catalogs.hero.count++;
  await assert.rejects(h.service.query({action: 'search', module: 'hero', limit: 1, cursor: first.nextCursor}), {code: 'snapshot_changed'});
});
test('network fallback is labelled; schema changes retain old cache but fail closed, never false fresh', async t => {
  let mode = 'good';
  const h = setup(t, {read: async (kind, params, opts, data) => {
    if (mode === 'network') throw new PromiliaError('network_failed');
    return {status: 200, data: mode === 'schema' ? {...data.catalogs.hero, schemaVersion: 'unknown'} : data.catalogs.hero};
  }});
  await h.service.query({action: 'search', module: 'hero'}); h.advance(7 * 3600000); mode = 'network';
  const fallback = await h.service.query({action: 'search', module: 'hero'}); assert.equal(fallback.sources[0].stale, true); assert.equal(fallback.sources[0].warning, 'network_failed');
  mode = 'schema'; await assert.rejects(h.service.query({action: 'search', module: 'hero'}), {code: 'schema_changed'});
});
test('shared resource waiters cancel independently and stopping cancels reads before closing SQLite', async t => {
  const gate = Promise.withResolvers();
  const h = setup(t, {read: async (kind, params, opts, data) => {await gate.promise; opts.signal.throwIfAborted(); return {status: 200, data: data.catalogs.hero};}});
  const controller = new AbortController(), options = {signal: controller.signal};
  const first = assert.rejects(h.service.query({action: 'search', module: 'hero'}, options), {code: 'cancelled'});
  const second = h.service.query({action: 'search', module: 'hero'}); controller.abort(); await first;
  gate.resolve(); assert.equal((await second).total, 3); assert.equal(h.calls.length, 1);
  await h.service.stop(); await assert.rejects(h.service.query({action: 'discover'}), {code: 'service_stopped'});
});
test('huge reads offer precise projection and paged strings, never invalid JSON or unlabelled truncation', async t => {
  const h = setup(t, {config: {maxOutputBytes: 4096}}); h.data.details['hero:1'].body = '星原'.repeat(10000);
  const target = {module: 'hero', id: '1'};
  const root = await h.service.query({action: 'read', target}); assert.equal(root.status, 'needs_projection'); assert(root.structure.fields.some(row => row.key === 'body'));
  let cursor, text = '';
  do {const result = await h.service.query({action: 'read', target, path: '/body', ...(cursor ? {cursor} : {})}); assert(Buffer.byteLength(JSON.stringify(result)) <= 4400); text += result.text; cursor = result.nextCursor;} while (cursor);
  assert.equal(text, h.data.details['hero:1'].body);
  await assert.rejects(h.service.query({action: 'read', target, owner: 'spoof'}), {code: 'invalid_input'});
});
test('private plan version/idempotency, comparison, result ownership and restart persistence', async t => {
  const h = setup(t), options = {actor};
  const plan = {name: '开荒方案', kind: 'trial', payload: {assumptions: ['不是账号事实'], power: 1}, requestKey: 'trial:1'};
  const first = await h.service.query({action: 'plan_save', plan}, options);
  assert.deepEqual(await h.service.query({action: 'plan_save', plan}, options), first);
  await assert.rejects(h.service.query({action: 'plan_save', plan: {...plan, name: 'changed'}}, options), {code: 'idempotency_conflict'});
  const updated = await h.service.query({action: 'plan_save', plan: {...plan, id: first.id, expectedVersion: 1, requestKey: 'trial:2', payload: {power: 2}}}, options); assert.equal(updated.version, 2);
  await assert.rejects(h.service.query({action: 'plan_save', plan: {...plan, id: first.id, expectedVersion: 1, requestKey: 'stale'}} , options), {code: 'version_conflict'});
  const other = await h.service.query({action: 'plan_save', plan: {...plan, name: '第二方案', requestKey: 'trial:3'}}, options);
  const comparison = await h.service.query({action: 'plan_compare', planIds: [first.id, other.id], fields: ['/payload/power', '/payload/missing']}, options);
  assert.equal(comparison.items[0].values['/payload/power'], 2); assert.deepEqual(comparison.items[0].values['/payload/missing'], {status: 'missing'});
  await assert.rejects(h.service.query({action: 'plan_compare', planIds: [first.id, first.id], fields: ['/payload/power']}, options), {code: 'invalid_input'});
  assert.match((await h.service.query({action: 'plan_list'}, options)).notice, /完整ID/);
  const resultId = h.service.plans.putResult(actor.key, {input: {hypothesis: 1}});
  await assert.rejects(h.service.query({action: 'result', resultId}, {actor: {...actor, key: 'qq:user:other'}}), {code: 'result_not_found'});
  await h.service.stop();
  const restarted = new PromiliaService(h.config, {client: h.client}); t.after(() => restarted.stop());
  assert.equal((await restarted.query({action: 'plan_get', planId: first.id}, options)).value.version, 2);
  assert.equal((await restarted.query({action: 'result', resultId}, options)).value.input.hypothesis, 1);
  await assert.rejects(restarted.query({action: 'plan_get', planId: first.id}, {actor: {...actor, key: 'qq:user:other'}}), {code: 'plan_not_found'});
  assert.equal(fs.statSync(path.join(h.config.planRoot, 'plans.sqlite')).mode & 0o777, 0o600);
});
test('private directory symlinks and before-effect revoked invocations cannot write', async t => {
  const h = setup(t); const link = path.join(h.root, 'link'); fs.symlinkSync(h.root, link);
  assert.throws(() => new PlanStore(path.join(link, 'escape')), {code: 'invalid_config'});
  const plan = {name: 'no', kind: 'trial', payload: {}, requestKey: 'revoke'}; let checks = 0;
  await assert.rejects(h.service.query({action: 'plan_save', plan}, {actor, assertCurrent() {if (++checks === 2) throw new PromiliaError('access_denied');}}), {code: 'access_denied'});
  assert.equal(h.service.plans.list(actor.key).total, 0);
});
test('plan continuation points directly to original inputs/outputs, never trusts payload summaries or another owner reference', async t => {
  const h = setup(t), options = {actor}, store = h.service.plans;
  const first = store.putResult(actor.key, {operation: 'hero_stats', input: {heroId: '1'}, output: {attack: 12.25}});
  const batch = store.putResult(actor.key, {operation: 'enemy_stats', items: [{input: {enemyId: '1'}, output: {hp: 30}}]});
  const other = store.putResult('qq:user:other', {operation: 'hero_stats', input: {heroId: 'private'}, output: {private: true}});
  const saved = await h.service.query({action: 'plan_save', plan: {name: '续接试算', kind: 'trial', requestKey: 'navigation',
    payload: {summary: {attack: 999}, 'refs/~': {first, duplicate: first, batch, other, missing: 'f'.repeat(64)}}}}, options);
  const loaded = await h.service.query({action: 'plan_get', planId: saved.id, fields: ['/name']}, options);
  assert.equal(loaded.value['/name'], '续接试算'); assert.equal(loaded.continuation.results.length, 2);
  const [singleLink, batchLink] = loaded.continuation.results;
  assert.equal(singleLink.resultId, first); assert.equal(singleLink.payloadPath, '/payload/refs~1~0/first');
  assert.equal(singleLink.operation, 'hero_stats'); assert(!JSON.stringify(loaded.continuation).includes(other));
  assert(!JSON.stringify(loaded.continuation).includes('999'));
  assert.deepEqual((await h.service.query(singleLink.readInput, options)).value, {heroId: '1'});
  assert.equal((await h.service.query(singleLink.inspectOutput, options)).structure.path, '/output');
  assert.deepEqual((await h.service.query(batchLink.readInput, options)).items, [{'/input': {enemyId: '1'}}]);
  assert.equal((await h.service.query(batchLink.inspectOutput, options)).structure.path, '/items/0/output');
  await assert.rejects(h.service.query(singleLink.readInput, {actor: {...actor, key: 'qq:user:other'}}), {code: 'result_not_found'});
});
test('plan result navigation obeys both count and configured output byte bounds', async t => {
  for (const maxOutputBytes of [4096, 20000]) {
    const h = setup(t, {config: {maxOutputBytes}}), refs = Array.from({length: 16}, (_, index) => h.service.plans.putResult(actor.key,
      {operation: 'hero_stats', input: {heroId: String(index)}, output: {attack: index}}));
    const saved = await h.service.query({action: 'plan_save', plan: {name: '有界导航', kind: 'trial', requestKey: 'bounds', payload: {refs}}}, {actor});
    const loaded = await h.service.query({action: 'plan_get', planId: saved.id, fields: ['/name']}, {actor});
    assert(loaded.continuation.results.length > 0 && loaded.continuation.results.length <= 8);
    if (maxOutputBytes === 20000) assert.equal(loaded.continuation.results.length, 8);
    assert(Buffer.byteLength(JSON.stringify(loaded)) <= maxOutputBytes);
  }
});
