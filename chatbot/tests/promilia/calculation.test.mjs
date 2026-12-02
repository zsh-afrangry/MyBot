// Synthetic inputs only. No live Wiki, paid models, real QQ or production state.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {heroStats, roundEven, enemyStats, breakPreview, counterPreview, petConfig} from '../../plugins/kurumi-promilia/numeric.js';
import {production, productionRate} from '../../plugins/kurumi-promilia/production.js';
import {capture, training} from '../../plugins/kurumi-promilia/probability.js';
import {linearProgram} from '../../plugins/kurumi-promilia/optimizer.js';
import {sourceBudget} from '../../plugins/kurumi-promilia/progression.js';
import {battleEffects, damagePanel} from '../../plugins/kurumi-promilia/buffs.js';
import {damageSequence, damageHit} from '../../plugins/kurumi-promilia/damage.js';
import {resetCalendar} from '../../plugins/kurumi-promilia/calendar.js';
import {baseSkillLevels, effectiveSkillLevels} from '../../plugins/kurumi-promilia/skills.js';
import {calculate} from '../../plugins/kurumi-promilia/calculator.js';
import {digest} from '../../plugins/kurumi-promilia/store.js';
import {validateShape, OPERATIONS} from '../../plugins/kurumi-promilia/calculation-contracts.js';
import {PromiliaError, MODEL_VERSION} from '../../plugins/kurumi-promilia/policy.js';
import {setup, actor} from './fixtures.mjs';

function tinyHero() {
  const numeric = {id: 'h', maxLevel: 2, skills: [{id: 's'}], ranks: [{rank: 1, levelLimit: 1, attributes: {'1': 10}, runes: [{slot: 1, attributes: {'1': 5}, skill: {'0': 2}}]}, {rank: 2, levelLimit: 2, attributes: {}, runes: []}]};
  const detail = {id: 'h', title: '合成', numeric, skills: [{id: 's', title: '合成技能', levels: [{level: 1, description: ''}]}]};
  const model = {heroes: {h: {profession: 'p', base: [{'1': 100, '3': 50}, {'1': 200, '3': 80}], favorability: [], grades: []}}, souls: [],
    equipment: [{id: 'e', slot: 1, maxLevel: 2, maxStar: 1, quality: [{grade: 1, multiplier: 1}], main: [{battleInfo: '1', name: '攻击', ratio: false, levels: [{level: 0, value: 10}, {level: 2, value: 30}]}], entries: [{star: 1, id: '1024', level: 1}]}],
    attributes: [{id: '1', name: '攻击', groupType: 1, section: 1, order: 1}, {id: '1001', baseId: '1', groupType: 2}, {id: '2001', baseId: '1', groupType: 3}],
    entries: {'1024': [{id: '1024', name: '合成叠层', level: 1, attributes: {'1001': 1000}, description: '超限强度增加10点，超限会心率提高3%，最多叠加2层。'}]}, display: {splitIds: ['1']}};
  return {numeric, model, detail};
}
const rules = {fz: {levelPressure: [Math.fround(.96)], serverAuthorityNotice: '服务器为准'}, S$: {referenceMaxStance: 1000, heroes: [{heroId: 'h', tier: 'standard', ratioRaw: 2500}], tiers: {standard: {ratioRaw: 2500}, specialized: {ratioRaw: 5000}}}, To: [], YH: {MV: 1000, pO: 10000}};
const productionModel = () => ({profiles: [{id: 'production-test', field: 'speed', mode: 'time', buffId: '1', conditions: {'2033': '1'}, laborIds: ['1']}], scores: [{id: 1, speed: 1000}],
  buffs: {'1': {type: 2, algorithm: 3}, '2004': {type: 2, algorithm: 3}}, limits: {productionSeconds: 10}, talents: [], worldBuildings: [], technology: []});

test('round-to-even ties, float32 panel splits and full-stack equipment gates remain separate', () => {
  assert.deepEqual([.5, 1.5, 2.5, 3.5].map(roundEven), [0, 2, 2, 4]);
  const {numeric, model, detail} = tinyHero(), config = {runeSlots: [1], equipment: [{id: 'e'}, {id: ''}, {id: ''}, {id: ''}, {id: ''}]};
  const panel = heroStats(numeric, model, config); assert.equal(panel.raw['1'], 115); assert.equal(panel.rows[0].black, 105); assert.equal(panel.rows[0].total, Math.fround(115 * Math.fround(1.1)));
  assert.equal(damagePanel(panel).raw['1001'], 0);
  const key = 'equipment:h:skill:1024:stacks';
  for (const [stacks, expected] of [[0, 0], [1, 0], [2, 1]]) {
    const effects = battleEffects(model, [{detail, panel, effectStacks: {[key]: stacks}}]);
    assert.equal(effects.buffs.find(row => row.kind === 'overloadCrit').stacks, expected);
  }
  assert.throws(() => heroStats(numeric, model, {runeSlots: [999]}), {code: 'invalid_rune_slot'});
  assert.throws(() => heroStats(numeric, model, {...config, equipment: [{id: ''}, {id: 'e'}, {id: ''}, {id: ''}, {id: ''}]}), {code: 'invalid_equipment_slot'});
  assert.throws(() => petConfig({maxLevel: 100}, {factorIds: ['x', 'x']}), {code: 'invalid_input'});
  const factorIds = Array.from({length: 8}, (_, index) => String(index + 1));
  assert.deepEqual(petConfig({maxLevel: 100}, {factorIds}).factorIds, factorIds);
  assert.throws(() => petConfig({maxLevel: 100}, {factorIds: [...factorIds, '9']}), {code: 'invalid_input'});
  assert.throws(() => validateShape(OPERATIONS.pet_stats.input, {petId: '1', config: {factorIds: [...factorIds, '9']}}), {code: 'invalid_input'});
});
test('enemy preset multiplayer float32 correction, break clamps and counter minimum do not conflate', () => {
  const data = {maxLevel: 1, levels: [{level: 1, attack: 100, defense: 200, hp: 1000, weaknessPoint: 100}], presets: [{id: 'p', attributes: [{id: '5', raw: 15000}], multiplayer: [{players: 3, attributes: [{id: '5', raw: 20000}]}]}]};
  assert.equal(enemyStats(data, {presetId: 'p', players: 3}).hp, 3000);
  assert.throws(() => enemyStats(data, {level: 2}), {code: 'invalid_input'});
  assert.equal(breakPreview(rules, {breakPercent: 100, breakValue: 2.5}).estimatedDeduction, 2);
  assert.equal(breakPreview(rules, {breakPercent: 100, breakValue: 100, maxClamp: 10, minClamp: 20}).estimatedDeduction, 20);
  assert.equal(counterPreview(rules, {maxStance: 1}).estimatedDeduction, 1);
  assert.equal(counterPreview(rules, {maxStance: 0}).estimatedDeduction, 0);
  assert.throws(() => counterPreview(rules, {heroId: 'unknown'}), {code: 'unknown_counter'});
});
test('formal enemy inputs accept composite preset IDs and Lv110 but still enforce exact membership and dataset bounds', async t => {
  const h = setup(t), detail = h.data.details['enemy:1'];
  detail.enemyStats = {maxLevel: 110, levels: [{level: 110, attack: 100, defense: 200, hp: 1000, weaknessPoint: 100}],
    presets: [{id: 'dungeon:1:wave:0', attributes: [{id: '5', raw: 15000}], multiplayer: [{players: 3, attributes: [{id: '5', raw: 20000}]}]},
      {id: 'world:100:1:1', attributes: [], multiplayer: []}]};
  const request = {action: 'calculate', operation: 'enemy_stats', input: {enemyId: '1', level: 110, presetId: 'dungeon:1:wave:0', players: 3}};
  const first = await h.service.query(request, {actor});
  assert.equal(first.value.output.hp, 3000); assert.deepEqual(first.value.input, request.input);
  assert.equal((await h.service.query({...request, input: {...request.input, presetId: 'world:100:1:1'}}, {actor})).value.output.hp, 1000);
  for (const presetId of ['', 'dungeon:missing:wave:0', '../escape'])
    await assert.rejects(h.service.query({...request, input: {...request.input, presetId}}, {actor}), {code: 'unknown_preset'});
  for (const input of [{...request.input, level: 111}, {...request.input, players: 4}, {...request.input, presetId: 'x'.repeat(161)}])
    await assert.rejects(h.service.query({...request, input}, {actor}), {code: 'invalid_input'});
  assert.equal(h.calls.filter(row => row.kind === 'detail').length, 1);
  const smaller = {...detail.enemyStats, maxLevel: 100};
  assert.throws(() => enemyStats(smaller, {level: 110}), {code: 'invalid_input'});
  assert.doesNotThrow(() => validateShape(OPERATIONS.battle.input, {members: [{heroId: '1'}], target: {level: 110}}));
  assert.throws(() => validateShape(OPERATIONS.battle.input, {members: [{heroId: '1'}], target: {level: 111}}), {code: 'invalid_input'});
});
test('production matching, locked technologies, unsupported algorithms and minimum seconds are explicit', () => {
  const model = productionModel(), effect = (id, value, conditions = []) => ({id, name: id, effects: [{buffId: '1', params: [value], conditions}]});
  model.technology = [{...effect('locked', 1000), requiredPlayerLevel: 50}];
  const locked = production(model, {profileId: 'production-test', playerLevel: 1, technologyIds: ['locked'], baseSeconds: 5});
  assert.equal(locked.effectiveSeconds, 10); assert.equal(locked.locked.length, 1);
  const mismatch = productionRate(model, 1, model.profiles[0], {'2033': '1'}, [effect('wrong', 2000, [['2033', '2']])]);
  assert.equal(mismatch.combined, .1); assert.equal(mismatch.ignored.length, 1);
  model.buffs['1'].algorithm = 99;
  assert.equal(productionRate(model, 1, model.profiles[0], {}, [effect('unsupported', 2000)]).unsupported, true);
});
test('formal hatching rejects ignored base overrides, including the source value, without storing partial batches', async t => {
  const model = {...productionModel(), schemaVersion: 'azpr-pet-production/1', hatching: {baseSeconds: 1000, minimumSeconds: 5}};
  model.profiles.push({id: 'hatching', laborIds: ['9'], conditions: {}}); model.scores[0].EggTimeReduct = 1000;
  const h = setup(t, {read: async () => ({status: 200, data: model})});
  const input = {profileId: 'hatching', score: 1}, run = request => h.service.query({action: 'calculate', operation: 'production', ...request}, {actor});
  for (const baseSeconds of [undefined, null]) {
    const result = await run({input: {...input, ...(baseSeconds === undefined ? {} : {baseSeconds})}});
    const stored = h.service.plans.getResult(actor.key, result.resultId);
    assert.equal(stored.input.baseSeconds, null); assert.equal(stored.output.baseSeconds, 1000); assert.equal(stored.output.finalSeconds, 900);
  }
  const count = h.service.plans.db.prepare('SELECT COUNT(*) AS n FROM results').get().n;
  for (const baseSeconds of [0, 1, 1000, 1001]) for (const working of [true, false]) {
    const invalid = {...input, baseSeconds, working};
    assert.throws(() => production(model, invalid), {code: 'hatching_base_seconds_fixed'});
    await assert.rejects(run({input: invalid}), {code: 'hatching_base_seconds_fixed'});
    await assert.rejects(run({batch: [input, invalid]}), {code: 'hatching_base_seconds_fixed'});
  }
  assert.equal(h.service.plans.db.prepare('SELECT COUNT(*) AS n FROM results').get().n, count);
  const other = await run({input: {profileId: 'production-test', score: 1, baseSeconds: 1000}});
  assert.equal(other.value.input.baseSeconds, 1000); assert.equal(other.value.output.effectiveSeconds, 900);
  assert(OPERATIONS.production.limits.includes('baseSeconds') && OPERATIONS.production.limits.includes('null'));
});
test('training exact rational plans distinguish achieved, finite-zero, impossible and missing inputs', () => {
  const model = {schemaVersion: 'azpr-pet-training/2', ruleset: 'fixed-donor-client-preview-v1', rankLabels: ['F', 'E', 'D', 'C', 'B', 'A', 'S', 'SS', 'SSS'], dimensions: Array.from({length: 6}, (_, i) => ({attributeId: String(i)})),
    speciesById: {p: {rarity: 1, recommendedAttributeIds: ['0']}}, costByRarity: {'1': {recommended: 10, other: 20}}, weightsByRarity: {'1': Object.fromEntries(Array.from({length: 8}, (_, i) => [String(i + 1), Array.from({length: 9}, (_, j) => j > i ? 1 : 0)]))}, material: {key: '3:1'}};
  const form = {petId: 'p', axisIndex: 0, current: Array(6).fill(1), donor: Array(6).fill(9), goal: Array(6).fill(2), finite: false};
  const normal = training(model, [form]).rows[0]; assert.deepEqual(normal.plan.exactExpectedSupply, {numerator: '10', denominator: '1'}); assert.equal(normal.plan.reachProbability, 1);
  const zero = training(model, [{...form, finite: true, donorCount: 0}]).rows[0]; assert.equal(zero.plan.expectedSupply, 0); assert.equal(zero.plan.reachProbability, 0);
  const met = training(model, [{...form, current: Array(6).fill(3)}]).rows[0]; assert.equal(met.plan.expectedTries, 0); assert.equal(met.singleReachProbability, null);
  const missing = training(model, [{...form, current: Array(6).fill(null)}]).rows[0]; assert.equal(missing.plan, null); assert.equal(missing.status, 'needs-input');
});
test('formal card selections use exact string keys, not item IDs or coercion, and preserve source order', async t => {
  const parameters = {normal: {start: [0], guarantee: [3], up: [10000]}};
  const data = {version: 'synthetic', targets: [{id: 'pet', name: '合成奇波', h: 10000, c: 1000, survey: [0], profiles: [{id: 'normal', kind: 'normal', hpMax: null}]}],
    cards: [{id: 7, name: '合成卡甲', itemId: '1000007', ability: 30, parameters}, {id: 1, name: '合成卡乙', itemId: '1000001', ability: 40, parameters},
      {id: 'other', name: '合成卡丙', itemId: '1000002', ability: 50, parameters}],
    forceModel: {min: 1, max: 10000, initial: 20, levels: [{level: 20, cumulative: 21}], talents: [{id: 't', requiredLevel: 20, gain: 5}]},
    worldLevels: [1], constants: {boundary: 1000, maxDifficulty: 100, maxInfluence: 12000, food: 10}};
  const html = '<script>self.__next_f.push(' + JSON.stringify([1, '0:' + JSON.stringify({data}) + '\n']) + ')</script>';
  const h = setup(t, {read: async () => ({status: 200, data: html})}), input = {targetId: 'pet', profileId: 'normal', level: 20, hp: 30, world: 1, force: 41};
  const run = async cardIds => {
    const result = await h.service.query({action: 'calculate', operation: 'capture', input: {...input, ...(cardIds === undefined ? {} : {cardIds})}}, {actor});
    return h.service.plans.getResult(actor.key, result.resultId);
  };
  const all = await run(); assert.deepEqual(all.output.results.map(row => row.card.id), [7, 1, 'other']);
  for (const cardIds of [['1'], ['other'], ['1', '7']]) {
    const selected = await run(cardIds); assert.deepEqual(selected.input.cardIds, cardIds);
    assert.deepEqual(selected.output.results, all.output.results.filter(row => cardIds.includes(String(row.card.id))));
  }
  const count = h.service.plans.db.prepare('SELECT COUNT(*) AS n FROM results').get().n;
  for (const cardIds of [[], ['missing'], ['01'], ['1000001']]) await assert.rejects(run(cardIds), {code: 'invalid_card'});
  await assert.rejects(run(['1', '1']), {code: 'duplicate_selection'});
  for (const cardIds of [null, '1', [1], [''], ['1', 7], Array(11).fill('1')]) await assert.rejects(run(cardIds), {code: 'invalid_input'});
  assert.equal(h.service.plans.db.prepare('SELECT COUNT(*) AS n FROM results').get().n, count, 'invalid selection persisted a result');
  for (const cardIds of [[], null, [1], ['1', '1'], ['1000001']]) assert.throws(() => capture(data, {...input, cardIds}), {code: 'invalid_card'});
  const force = await h.service.query({action: 'calculate', operation: 'connection_force', input: {level: 20, talentIds: ['t']}}, {actor});
  assert.equal(force.value.output.total, 46);
  for (const [talentIds, code] of [[['missing'], 'invalid_talent'], [['t', 't'], 'duplicate_selection'], [[1], 'invalid_input']])
    await assert.rejects(h.service.query({action: 'calculate', operation: 'connection_force', input: {level: 20, talentIds}}, {actor}), {code});
});
test('two-phase LP covers feasibility, unboundedness and input bounds without arbitrary execution', () => {
  const result = linearProgram([[1, 1], [-1, 0]], [5, -1], [2, 1]); assert.equal(result.status, 'optimal'); assert.deepEqual(result.x, [5, 0]);
  assert.equal(linearProgram([[1], [-1]], [1, -2], [1]).status, 'infeasible');
  assert.equal(linearProgram([[-1]], [0], [1]).status, 'unbounded');
  assert.throws(() => linearProgram([[Infinity]], [1], [1]), {code: 'invalid_input'});
});
test('source budgets retain unresolved needs and never treat hypothetical inventory as observed data', () => {
  const model = {expItems: [], farms: [{id: 'f', difficulty: 1, requiredPlayerLevel: 1, stamina: 10, yields: {'3:a': 3, '3:b': 1}}], recipes: {}, periodic: {}, staminaSources: [], staminaPurchases: [], staminaSeconds: 360};
  const result = sourceBudget(model, [{kind: '3', id: 'a', quantity: 10}, {kind: '3', id: 'missing', quantity: 5}], {'3:a': 1});
  assert.equal(result.farms[0].runs, 3); assert.equal(result.stamina, 30); assert.equal(result.unresolved[0].key, '3:missing'); assert.equal(result.unresolved[0].unresolved, 5);
  assert.equal(result.recommendations['3:missing'][0].id, 'unknown');
});
test('mark consumption and timed effects apply to later hits, expire, and unknown targets block broken bonuses', () => {
  const panel = {raw: {'1': 100, '8': 15000}, level: 60, heroId: 'h', grade: 0};
  const action = {id: 'a', name: '合成', basis: 'ATK', ratio: 100, hits: 1, type: 'normal', element: '火', category: '星鸣技', part: 100, advantage: 0, broken: false, canCrit: true, buffs: [], consumeOptions: [{element: '雷', max: 5}]};
  const target = {defense: 0, level: 60, elementResistance: 0, resistance: 0};
  const result = damageSequence([action, {...action, id: 'b', delaySeconds: 16}], panel, [], [], target, rules, [], {'雷': 2}, false);
  assert.equal(result.rows[0].extra.length, 1); assert.equal(result.rows[0].consumed['雷'], 2); assert.equal(result.rows[1].consumed['雷'], undefined);
  const hit = damageHit({...action, broken: true}, panel, [], [], {...target, enemyId: 'unknown'}, rules); assert.equal(hit.factors['破架势易伤'], 1);
});
test('primary and support skill defaults and rounded damage totals keep their distinct meanings', () => {
  const {detail} = tinyHero(), config = {rank: 1, runeSlots: [1]};
  detail.skills[0].levels.push({level: 2}, {level: 3}, {level: 4});
  assert.deepEqual(baseSkillLevels(detail), {s: 1}); assert.deepEqual(baseSkillLevels(detail, {}, false), {s: 4});
  assert.deepEqual(effectiveSkillLevels(detail, config), {s: 3});
  assert.deepEqual(effectiveSkillLevels(detail, config, {}, false), {s: 4});
  assert.deepEqual(effectiveSkillLevels(detail, config, {s: 1}, false), {s: 1});
  const action = {id: 'a', basis: 'ATK', ratio: 100, hits: 1, type: 'normal', element: '无', category: '其他', part: 100, advantage: 0, broken: false, canCrit: true, buffs: []};
  const panel = {raw: {'1': 100.5, '7': 500, '8': 15000}, level: 60, heroId: 'h', grade: 0};
  const result = damageSequence([action], panel, [], [], {defense: 0, level: 60, elementResistance: 0, resistance: 0}, rules, [], {}, false);
  const hit = result.rows[0].parts[0];
  assert.equal(result.totals.expected, .95 * hit.normal + .05 * hit.critical);
  assert.notEqual(result.totals.expected, hit.unrounded.expected);
  assert(OPERATIONS.battle.output.includes('sequence.totals') && OPERATIONS.battle.limits.includes('最高级'));
});
test('calendar uses strict future resets, leap months and explicit timezone rather than browser state', () => {
  const rules = {sg: 'Asia/Shanghai', ej: {hour: 4}, oI: {day: 1, hour: 4}, a7: {day: 1, hour: 4}};
  assert.equal(resetCalendar(rules, {at: '2026-12-01T04:00:00+08:00'}).nextResetAt, '2026-12-01T20:00:00.000Z');
  assert.equal(resetCalendar(rules, {at: '2028-02-29T04:00:00+08:00', period: 'monthly'}).nextResetAt, '2028-02-29T20:00:00.000Z');
  assert.throws(() => resetCalendar(rules, {at: '2026-12-01'}), {code: 'invalid_input'});
});
test('formal reset preserves default/off/on switches in input and output without natural-language reinterpretation', async t => {
  const rules = {Tl: '3217420', sg: 'Asia/Shanghai', ej: {hour: 4}, oI: {day: 1, hour: 4}, a7: {day: 1, hour: 4, firstSkippedResetAt: Date.parse('2026-11-30T20:00:00Z')}};
  const h = setup(t, {read: async () => ({status: 200, data: 'JSON.parse(' + JSON.stringify(JSON.stringify(rules)) + ')'})});
  for (const firstMonthSkip of [undefined, false, true]) {
    const result = await h.service.query({action: 'calculate', operation: 'reset', input: {at: '2026-11-30T19:59:59Z', period: 'monthly', ...(firstMonthSkip === undefined ? {} : {firstMonthSkip})}}, {actor});
    const stored = h.service.plans.getResult(actor.key, result.resultId), enabled = firstMonthSkip ?? false;
    assert.equal(stored.input.firstMonthSkip, enabled); assert.equal(stored.output.firstMonthSkip, enabled);
    assert.equal(stored.output.firstMonthSkipStatus, enabled ? '开启' : '关闭');
    assert.equal(stored.output.nextResetAt, enabled ? '2026-12-31T20:00:00.000Z' : '2026-11-30T20:00:00.000Z');
  }
  for (const firstMonthSkip of ['false', 0, null])
    await assert.rejects(h.service.query({action: 'calculate', operation: 'reset', input: {at: '2026-11-30T19:59:59Z', firstMonthSkip}}, {actor}), {code: 'invalid_input'});
});
test('all operation contracts reject nested unknown keys, coercion, NaN, excessive arrays and wrong types', () => {
  for (const contract of Object.values(OPERATIONS)) assert.throws(() => validateShape(contract.input, {injected: true}), {code: 'invalid_input'});
  for (const input of [{heroId: '1', config: {level: '2'}}, {heroId: '1', config: {soul: {id: 'x', injected: true}}}, {heroId: '1', config: {equipment: []}}, {heroId: '../escape'}, {heroId: '1', config: {favorability: NaN}}])
    assert.throws(() => validateShape(OPERATIONS.hero_stats.input, input), {code: 'invalid_input'});
  for (const input of [{forms: []}, {forms: [{petId: '1', axisIndex: 6, current: [], donor: [], goal: []}]}]) assert.throws(() => validateShape(OPERATIONS.training.input, input), {code: 'invalid_input'});
});
test('formal calculation stores normalized inputs, source hashes, result references and owner-only restart state', async t => {
  const literal = 'JSON.parse(' + JSON.stringify(JSON.stringify({...rules, SQ: '3217420', xM: {}})) + ')';
  const h = setup(t, {read: async () => ({status: 200, data: literal})});
  const request = {action: 'calculate', operation: 'break', input: {breakPercent: 100, breakValue: 2.5}}, options = {actor};
  const first = await h.service.query(request, options); assert(first.resultId); assert.equal(first.value.output.estimatedDeduction, 2); assert.equal(first.value.input.currentRemainingStance, null);
  assert(first.value.inputHash && first.value.dataHash); assert.equal(first.value.sources.length, 1);
  const again = await h.service.query({...request, input: {$result: first.resultId, path: '/input'}}, options); assert.equal(again.value.output.estimatedDeduction, 2);
  await assert.rejects(h.service.query({...request, input: {$result: first.resultId, path: '/input'}}, {actor: {...actor, key: 'other'}}), {code: 'result_not_found'});
  const old = h.service.plans.putResult(actor.key, {modelVersion: 'different', input: request.input});
  await assert.rejects(h.service.query({...request, input: {$result: old, path: '/input'}}, options), {code: 'result_version_changed'});
  const forged = h.service.plans.putResult(actor.key, {modelVersion: MODEL_VERSION, input: request.input, sources: [{resourceUrl: first.value.sources[0].resourceUrl, sha256: 'old'}]});
  await assert.rejects(h.service.query({...request, input: {$result: forged, path: '/input'}}, options), {code: 'result_source_changed'});
  assert.equal(fs.statSync(path.join(h.config.planRoot, 'plans.sqlite')).mode & 0o777, 0o600);
});
test('calculation rechecks revocation before persisting a result, and cancellation leaves no result', async t => {
  const h = setup(t, {dependencies: {calculator: async () => ({output: {x: 1}})}});
  let checks = 0;
  await assert.rejects(h.service.query({action: 'calculate', operation: 'break', input: {}}, {actor, assertCurrent() {if (++checks > 1) throw new PromiliaError('access_denied');}}), {code: 'access_denied'});
  assert.equal(h.service.plans.db.prepare('SELECT COUNT(*) AS n FROM results').get().n, 0);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(h.service.query({action: 'calculate', operation: 'break', input: {}}, {actor, signal: controller.signal}));
  assert.equal(h.service.plans.db.prepare('SELECT COUNT(*) AS n FROM results').get().n, 0);
});
test('result references distinguish same-URL data partitions and reject changed data or raw bytes', async () => {
  const {detail, model} = tinyHero(), sharedUrl = 'https://promilia.wiki/reviewed-synthetic.js';
  const source = (data, sourceKey, url = sharedUrl) => ({data, sourceKey, url, hash: digest(data), rawSha256: digest('reviewed-synthetic-script'), stale: false, checkedAt: '2026-12-02T00:00:00Z', retrievedAt: '2026-12-02T00:00:00Z'});
  const snapshots = new Map([
    ['h', source(detail, 'detail:h', 'https://promilia.wiki/hero/h')], ['hero-loadout', source(model, 'hero-loadout', 'https://promilia.wiki/model.json.gz')],
    ['grade-rules', source({gb: [], HQ: {}}, 'grade-rules')], ['damage-rules', source(rules, 'damage-rules')],
  ]);
  const service = {async target(target) {return snapshots.get(target.resource ?? target.id);}};
  const request = {operation: 'battle', input: {members: [{heroId: 'h'}]}}, first = await calculate(service, request);
  const reuse = () => calculate(service, {operation: 'battle', input: {$result: 'stored', path: '/input'}}, {getResult: () => first});
  assert.deepEqual((await reuse()).output.sequence.totals, first.output.sequence.totals);
  const partition = snapshots.get('grade-rules'), oldHash = partition.hash;
  partition.hash = digest('changed extracted data'); await assert.rejects(reuse(), {code: 'result_source_changed'}); partition.hash = oldHash;
  const oldRaw = partition.rawSha256; partition.rawSha256 = digest('changed raw script');
  await assert.rejects(reuse(), {code: 'result_source_changed'}); partition.rawSha256 = oldRaw;
  const legacy = {...first, sources: first.sources.map(({sourceKey, ...row}) => row)};
  await assert.rejects(calculate(service, {operation: 'battle', input: {$result: 'stored', path: '/input'}}, {getResult: () => legacy}), {code: 'result_source_changed'});
});
test('battle persists resolved base skills and exposes primary star gains separately from support defaults', async () => {
  const {detail, model} = tinyHero(); detail.skills[0].levels.push({level: 2, description: ''}, {level: 3, description: ''}, {level: 4, description: ''});
  const support = {...detail, id: 'other', numeric: {...detail.numeric, id: 'other'}}; model.heroes.other = model.heroes.h;
  const data = {h: detail, other: support, 'hero-loadout': model, 'grade-rules': {gb: [], HQ: {}}, 'damage-rules': rules};
  const service = {async target(target) {const key = target.resource ?? target.id; return {data: data[key], hash: digest(data[key]), sourceKey: key, stale: false, url: 'https://promilia.wiki/' + key, checkedAt: 'synthetic', retrievedAt: 'synthetic'};}};
  const request = {operation: 'battle', input: {members: [{heroId: 'h', config: {runeSlots: [1]}}, {heroId: 'other', config: {runeSlots: [1]}}]}};
  const first = await calculate(service, request);
  assert.deepEqual(first.input.members.map(row => row.skillLevels), [{s: 1}, {s: 4}]);
  assert.deepEqual(first.output.memberSkillLevels.map(({base, effective}) => ({base, effective})), [{base: {s: 1}, effective: {s: 3}}, {base: {s: 4}, effective: {s: 4}}]);
  assert.deepEqual(first.output.memberSkillLevels[1].defaultedSkills, ['s']);
  request.input.members[1].skillLevels = {s: 1};
  const low = await calculate(service, request); assert.deepEqual(low.input.members[1].skillLevels, {s: 1}); assert.deepEqual(low.output.memberSkillLevels[1].effective, {s: 1});
  assert.deepEqual(low.output.memberSkillLevels[1].defaultedSkills, []);
});
