// Side effects: --live-wiki downloads fixed public Wiki resources and reviewed exact-hash
// scripts to ignored test-output/. Executes reviewed reference functions ONLY in the test VM.
// Creates isolated cache/plan SQLite under /tmp/opencode; never writes production or sends QQ.
// No paid model. --data must be an ignored research directory; --out must be a NEW report.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {oracle} from './oracle.mjs';
import {numericCases} from './numeric-cases.mjs';
import {PromiliaService} from '../../plugins/kurumi-promilia/service.js';
import {PromiliaClient} from '../../plugins/kurumi-promilia/client.js';
import {literalResource, flightProps} from '../../plugins/kurumi-promilia/content.js';
import {MODEL_VERSION, RESOURCES} from '../../plugins/kurumi-promilia/policy.js';
import {OPERATIONS} from '../../plugins/kurumi-promilia/calculation-contracts.js';
import {damagePanel} from '../../plugins/kurumi-promilia/buffs.js';
const repo = fileURLToPath(new URL('../../../', import.meta.url)), flags = process.argv.slice(2);
const option = key => flags[flags.indexOf(key) + 1], data = option('--data'), out = option('--out'), live = flags.includes('--live-wiki');
for (const file of [data, out]) assert(path.isAbsolute(file ?? '') && file.startsWith(path.join(repo, 'test-output') + path.sep));
assert(!fs.existsSync(out), 'report must be new');
const root = fs.mkdtempSync('/tmp/opencode/promilia-numeric-'), hashes = new Map(), resources = new Map(), models = new Map();
const report = {passed: false, level: 'isolated same-version independent original-function comparisons + formal service calculations', modelVersion: MODEL_VERSION,
  network: live ? 'real Wiki refreshed' : 'cached public inputs; no live freshness claim', paidRequests: 0, realQqSends: 0, tolerances: 'integer/float32/exact rational: exact; production LP: relative 1e-9; all numeric comparisons absolute floor 1e-9', cases: []};
const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const clean = value => JSON.parse(JSON.stringify(value));
let service;
function check(name, actual, expected, input = {}, tolerance = 0) {
  actual = clean(actual); expected = clean(expected);
  const near = (a, b, at = '') => {
    if (typeof a === 'number' && typeof b === 'number' && tolerance) {assert(Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * tolerance), name + at + ': ' + a + ' != ' + b); return;}
    if (a && b && typeof a === 'object' && typeof b === 'object') {assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), name + at); for (const key of Object.keys(a)) near(a[key], b[key], at + '/' + key); return;}
    assert.deepEqual(a, b, name + at);
  };
  near(actual, expected);
  report.cases.push({name, passed: true, inputHash: hash(input), actualHash: hash(actual), expectedHash: hash(expected), tolerance});
}
function get(name) {
  if (!models.has(name)) {
    const file = path.join(data, 'assets', 'content_v2_' + name + '.json'), bytes = fs.readFileSync(file);
    hashes.set(path.relative(data, file), hash(bytes)); models.set(name, JSON.parse(bytes));
  }
  return models.get(name);
}
function text(name) {const file = path.join(data, name), bytes = fs.readFileSync(file); hashes.set(name, hash(bytes)); return bytes.toString('utf8');}
function resource(name) {
  if (!resources.has(name)) {
    const spec = RESOURCES[name];
    resources.set(name, spec.format === 'literal' ? text('oracle-raw/' + spec.path.split('/').at(-1))
      : spec.page ? text(name === 'capture' ? 'capture.html' : 'pet_training.html') : get(name === 'progression-planner' ? 'progression-planner-v2' : name));
  }
  return resources.get(name);
}
try {
  if (live) {
    fs.mkdirSync(path.join(data, 'assets'), {recursive: true, mode: 0o700});
    const client = new PromiliaClient();
    const save = async (kind, params, file) => {
      const result = await client.read(kind, params); assert.equal(result.status, 200);
      fs.writeFileSync(path.join(data, file), typeof result.data === 'string' ? result.data : JSON.stringify(result.data), {mode: 0o600}); return result.data;
    };
    for (const name of ['hero-loadout', 'pet-attribute-model', 'progression-planner', 'pet-production', 'capture', 'training']) {
      const spec = RESOURCES[name], file = spec.page ? name === 'capture' ? 'capture.html' : 'pet_training.html' : 'assets/content_v2_' + (name === 'progression-planner' ? 'progression-planner-v2' : name) + '.json';
      await save('resource', {resource: name}, file);
    }
    for (const module of ['hero', 'pet', 'enemy']) {
      const catalog = await save('catalog', {module}, `assets/content_v2_catalogs_${module}.json`);
      const ids = module === 'hero' ? catalog.items.map(row => row.id) : module === 'pet' ? ['500258', catalog.items[0].id] : ['300032'];
      for (const id of [...new Set(ids)]) await save('detail', {module, id}, `assets/content_v2_details_${module}_${id}.json`);
    }
  }
  const baseline = await oracle(data, {allowNetwork: live}); report.originalScripts = baseline.hashes;
  const heroes = get('catalogs_hero').items.map(row => get('details_hero_' + row.id));
  const petIds = get('catalogs_pet').items.filter((_, index) => index % 37 === 0).map(row => row.id).filter(id => fs.existsSync(path.join(data, 'assets/content_v2_details_pet_' + id + '.json')));
  if (!petIds.includes('500258')) petIds.push('500258');
  const pets = petIds.map(id => get('details_pet_' + id));
  const rules = name => literalResource(resource(name), RESOURCES[name].keys);
  numericCases({baseline, get, heroes, pets, damageRules: rules('damage-rules'), gradeRules: rules('grade-rules'), breakRules: rules('break-rules'), calendarRules: rules('reset-calendar'),
    captureData: flightProps(resource('capture'), 'data'), trainingModel: flightProps(resource('training'), 'index'), check});
  const client = {async read(kind, params) {
    return {status: 200, data: structuredClone(kind === 'resource' ? resource(params.resource) : kind === 'catalog' ? get('catalogs_' + params.module) : get(`details_${params.module}_${params.id}`))};
  }};
  service = new PromiliaService({cacheRoot: path.join(root, 'public'), planRoot: path.join(root, 'private')}, {client});
  const actor = {owner: true, key: 'qq:user:synthetic-numeric'}, context = {actor};
  const inputs = {
    hero_stats: {heroId: heroes[0].id}, equipment_stats: {equipmentId: get('hero-loadout').equipment[0].id}, pet_stats: {petId: '500258'}, enemy_stats: {enemyId: '300032'},
    break: {breakPercent: 200, breakValue: 234.5}, counter: {}, reset: {at: '2026-12-02T00:00:00Z'},
    capture: (() => {const data = flightProps(resource('capture'), 'data'), target = data.targets[0], profile = target.profiles[0]; return {targetId: target.id, profileId: profile.id, level: 20, hp: Math.min(profile.hpMax ?? 100, 100), world: 1, force: 20};})(),
    connection_force: {level: 20}, training: {forms: [{petId: '500258', axisIndex: 0, current: [3, null, null, null, null, null], donor: [9, null, null, null, null, null], goal: [9, null, null, null, null, null]}]},
    production: {profileId: 'hatching'}, progression: {targets: [{module: 'hero', id: heroes[0].id, level: 20, rank: 1, runes: []}]}, ranch: {needs: {'3:1': 100}}, collection: {needs: {'3:1': 100}}, skills: {heroId: heroes[0].id}, battle: {members: [{heroId: heroes[0].id}]},
  };
  for (const name of Object.keys(OPERATIONS)) {
    const result = await service.query({action: 'calculate', operation: name, input: inputs[name], fields: ['/modelVersion', '/inputHash', '/dataHash']}, context);
    assert(result.resultId, 'formal ' + name);
    const stored = service.plans.getResult(actor.key, result.resultId); assert(stored.output && stored.sources.length); assert.equal(stored.modelVersion, MODEL_VERSION);
    check('formal-service:' + name, result.value['/modelVersion'], MODEL_VERSION, stored.input);
    await assert.rejects(service.query({action: 'calculate', operation: name, input: {...inputs[name], injectedUnknownKey: true}}, context), {code: 'invalid_input'});
    report.cases.push({name: 'invalid-unknown-key:' + name, passed: true});
    await assert.rejects(service.query({action: 'calculate', operation: name, batch: Array(21).fill(inputs[name])}, context), {code: 'invalid_input'});
    report.cases.push({name: 'invalid-batch:' + name, passed: true});
  }
  const captureData = flightProps(resource('capture'), 'data'), captureInput = {cake: false, surveyLevel: 1, ...inputs.capture, attempts: [1, 3, 100]};
  const captureBaseline = clean(baseline.capture.evaluate(captureData, captureInput));
  const selectedCards = [...captureData.cards.map(card => [String(card.id)]), captureData.cards.map(card => String(card.id)).reverse()];
  const profile = captureData.targets.find(row => row.id === captureInput.targetId).profiles.find(row => row.id === captureInput.profileId);
  const projectCapture = rows => rows.map(({card, base, expected, p95, guarantee, firstPanel}) => ({card: {id: card.id, name: card.name, itemId: card.itemId}, base, expected, p95, guarantee, firstPanel}));
  for (const cardIds of selectedCards) {
    const input = {...captureInput, cardIds}, result = await service.query({action: 'calculate', operation: 'capture', input, fields: ['/output']}, context);
    const stored = service.plans.getResult(actor.key, result.resultId);
    const expected = captureBaseline.filter(row => cardIds.includes(String(row.card.id)));
    check('formal-card-selection:' + cardIds.join(','), projectCapture(stored.output.results), projectCapture(expected), input);
    check('formal-card-attempts:' + cardIds.join(','), stored.output.results.map(row => row.attempts.map(({attempt, probability, panel}) => ({attempt, probability, panel}))),
      expected.map(row => input.attempts.map(attempt => {const result = baseline.capture.attempt(row.base, row.card.parameters[profile.kind], input.world, attempt); return {attempt, probability: result.probability, panel: result.panel};})), input);
    check('formal-card-input:' + cardIds.join(','), stored.input.cardIds, cardIds, input);
  }
  const forceMaxLevel = Math.max(...captureData.forceModel.levels.map(row => row.level));
  for (const talent of captureData.forceModel.talents) for (const level of [...new Set([1, Math.max(1, talent.requiredLevel - 1), talent.requiredLevel, forceMaxLevel])]) {
    const input = {level, talentIds: [talent.id]}, result = await service.query({action: 'calculate', operation: 'connection_force', input, fields: ['/output']}, context);
    const expected = captureData.forceModel.initial + captureData.forceModel.levels.find(row => row.level === level).cumulative + (level >= talent.requiredLevel ? talent.gain : 0);
    check('formal-force-talent:' + talent.id + ':' + level, service.plans.getResult(actor.key, result.resultId).output.total, expected, input);
  }
  const productionData = get('pet-production'), hatchingProfile = productionData.profiles.find(row => row.id === 'hatching');
  const hatchingTalents = [null, ...productionData.talents.filter(row => hatchingProfile.laborIds.includes(row.laborId))];
  for (const score of [1, 50, 100]) for (const working of [true, false]) for (const talent of hatchingTalents) for (const baseSeconds of [undefined, null]) {
    const input = {profileId: 'hatching', score, working, talentIds: talent ? [talent.id] : [], ...(baseSeconds === undefined ? {} : {baseSeconds})};
    const result = await service.query({action: 'calculate', operation: 'production', input}, context), stored = service.plans.getResult(actor.key, result.resultId);
    const expected = baseline.load(49852).eT(productionData, score, stored.input.conditions, working && talent ? [talent] : [], working);
    const projection = value => Object.fromEntries(['baseSeconds', 'minimumSeconds', 'finalSeconds', 'beforeFloor', 'percentReduction', 'scoreReduction', 'fixedSeconds'].map(key => [key, value[key]]));
    check(`formal-hatching:${score}:${working}:${talent?.id ?? 'none'}:${baseSeconds === undefined ? 'default' : 'null'}`, projection(stored.output), projection(expected), input);
    assert.equal(stored.input.baseSeconds, null);
  }
  const enemy = get('details_enemy_300032').enemyStats;
  for (const level of [1, enemy.maxLevel]) for (const players of [1, 2, 3]) for (const preset of [undefined, ...enemy.presets]) {
    const input = {enemyId: '300032', level, players, ...(preset ? {presetId: preset.id} : {})};
    const result = await service.query({action: 'calculate', operation: 'enemy_stats', input, fields: ['/output']}, context);
    const stored = service.plans.getResult(actor.key, result.resultId), row = enemy.levels.find(row => row.level === level);
    const expected = Object.fromEntries([['attack', '1'], ['defense', '3'], ['hp', '5'], ['weaknessPoint', '201']].map(([key, id]) => [key, baseline.enemy.stat(row[key], preset, players, id)]));
    check(`formal-enemy:${level}:${players}:${preset?.id ?? 'none'}`, Object.fromEntries(Object.keys(expected).map(key => [key, stored.output[key]])), expected, input);
    check(`formal-enemy-input:${level}:${players}:${preset?.id ?? 'none'}`, stored.input, input, input);
  }
  const calendar = rules('reset-calendar');
  for (const period of ['daily', 'weekly', 'monthly']) for (const firstMonthSkip of [undefined, false, true]) {
    const input = {at: new Date(calendar.a7.firstSkippedResetAt - 1000).toISOString(), period, ...(firstMonthSkip === undefined ? {} : {firstMonthSkip})};
    const result = await service.query({action: 'calculate', operation: 'reset', input, fields: ['/output']}, context);
    const stored = service.plans.getResult(actor.key, result.resultId), enabled = firstMonthSkip ?? false;
    const next = period === 'daily' ? baseline.load(50571).HA(new Date(input.at)) : baseline.load(51765).Kq(Date.parse(input.at), period, period === 'weekly' ? calendar.oI : calendar.a7, enabled).nextReset;
    check(`formal-calendar:${period}:${firstMonthSkip ?? 'default'}`, {nextReset: stored.output.nextReset, inputFlag: stored.input.firstMonthSkip, outputFlag: stored.output.firstMonthSkip, status: stored.output.firstMonthSkipStatus},
      {nextReset: next, inputFlag: enabled, outputFlag: enabled, status: enabled ? '开启' : '关闭'}, input);
  }
  const levels = Object.fromEntries(heroes[0].skills.map(row => [row.id, 1]));
  const skillResult = await service.query({action: 'calculate', operation: 'skills', input: {heroId: heroes[0].id, skillLevels: levels}, fields: ['/output/effectiveLevels']}, context);
  const skill = service.plans.getResult(actor.key, skillResult.resultId).output.presets.find(row => row.usable && row.components.length);
  assert(skill);
  const soulProfession = get('hero-loadout').souls.find(row => row.id === '10018').profession;
  const soulMembers = heroes.filter(row => get('hero-loadout').heroes[row.id].profession === soulProfession).slice(0, 3).map((detail, index) => ({heroId: detail.id, config: {level: 60, rank: 5, grade: 6, soul: {id: '10018'}}, effectStacks: {'soul:10018:0': index}, skillLevels: index ? {} : levels}));
  const fight = await service.query({action: 'calculate', operation: 'battle', input: {members: soulMembers, actions: [{skillId: skill.skillId, presetId: skill.id}, {manual: {basis: 'ATK', type: 'normal', ratio: 100, hits: 2, element: '雷', category: '其他'}, consumeOptions: [{element: '雷', max: 3, perMarkHit: true}]}], initialMarks: {'雷': 5}}, fields: ['/output/sequence/totals']}, context);
  const fightStored = service.plans.getResult(actor.key, fight.resultId), actualFight = fightStored.output;
  const reusedFight = await service.query({action: 'calculate', operation: 'battle', input: {$result: fight.resultId, path: '/input'}, fields: ['/output/sequence/totals']}, context);
  check('formal-battle-reference-partitions', reusedFight.value['/output/sequence/totals'], actualFight.sequence.totals, {resultId: fight.resultId});
  const nativeEffects = baseline.load(43201).__test.ui(get('hero-loadout'), Object.fromEntries(heroes.map(row => [row.id, row])), {members: soulMembers.map((member, index) => ({hero: member.heroId, selection: actualFight.panels[index].config, skillLevels: member.skillLevels, effectStacks: member.effectStacks})), buffs: [], disabledSeries: [], optedInSeries: []});
  check('formal-team-damage', actualFight.sequence.totals, baseline.load(43201).__test.W(actualFight.actions, damagePanel(actualFight.panels[0]), nativeEffects.buffs, nativeEffects.sources, fightStored.input.target, actualFight.enabledSeries, fightStored.input.initialMarks).totals, fightStored.input);
  const highTargetFight = await service.query({action: 'calculate', operation: 'battle', input: {...fightStored.input, target: {...fightStored.input.target, level: 110, suppression: true}}, fields: ['/output/sequence/totals']}, context);
  const highStored = service.plans.getResult(actor.key, highTargetFight.resultId);
  check('formal-team-target-110', highStored.output.sequence.totals, baseline.load(43201).__test.W(highStored.output.actions, damagePanel(highStored.output.panels[0]), nativeEffects.buffs, nativeEffects.sources, highStored.input.target, highStored.output.enabledSeries, highStored.input.initialMarks).totals, highStored.input);
  const bad = [
    ...[[[], 'invalid_card'], [['unknown'], 'invalid_card'], [[captureData.cards[0].itemId], 'invalid_card'],
      [[String(captureData.cards[0].id), String(captureData.cards[0].id)], 'duplicate_selection'], [[captureData.cards[0].id], 'invalid_input']]
      .map(([cardIds, code]) => ['capture', {...captureInput, cardIds}, code]),
    ['connection_force', {level: 20, talentIds: ['missing']}, 'invalid_talent'],
    ['connection_force', {level: forceMaxLevel + 1}, 'invalid_input'],
    ['enemy_stats', {enemyId: '300032', level: enemy.maxLevel + 1}, 'invalid_input'],
    ['enemy_stats', {enemyId: '300032', presetId: 'dungeon:missing:wave:1'}, 'unknown_preset'],
    ['enemy_stats', {enemyId: '300032', presetId: ''}, 'unknown_preset'],
    ['hero_stats', {heroId: heroes[0].id, config: {equipment: [{id: 'nonexistent'}, {id: ''}, {id: ''}, {id: ''}, {id: ''}]}}, 'invalid_equipment_slot'],
    ['pet_stats', {petId: '500258', config: {pulseCount: 100}}, 'invalid_input'],
    ['pet_stats', {petId: '500258', config: {potentials: {notAnAttribute: 3}}}, 'invalid_potential'],
    ['production', {profileId: 'hatching', talentIds: ['missing']}, 'unknown_production_effect'],
    ...[0, 1, productionData.hatching.baseSeconds, productionData.hatching.baseSeconds + 1].map(baseSeconds => ['production', {profileId: 'hatching', baseSeconds}, 'hatching_base_seconds_fixed']),
    ['progression', {...inputs.progression, config: {staminaSources: ['missing']}}, 'unknown_stamina_source'],
    ['progression', {...inputs.progression, choices: {'3:1': 'missing'}}, 'unknown_material_source'],
    ['progression', {targets: [{...inputs.progression.targets[0], choices: {missing: 'missing'}}]}, 'invalid_material_choice'],
    ['battle', {members: [soulMembers[0], {...soulMembers[1], config: {equipment: [{id: get('hero-loadout').equipment[0].id}, {id: ''}, {id: ''}, {id: ''}, {id: ''}]}}]}, 'support_equipment_not_modeled'],
    ['battle', {members: [{heroId: heroes[0].id, setId: '7'}]}, 'invalid_input'],
    ['battle', {members: [{heroId: heroes[0].id}], enabledSeries: ['missing']}, 'unknown_effect_series'],
    ['battle', {members: [{heroId: heroes[0].id}], actions: [{manual: {basis: 'ATK', type: 'normal', ratio: 100, hits: 1, element: '雷', category: '其他'}, marksBefore: {notAnElement: 2}}]}, 'invalid_input'],
  ];
  for (const [operation, input, code] of bad) {
    await assert.rejects(service.query({action: 'calculate', operation, input}, context), {code});
    report.cases.push({name: 'dynamic-invalid:' + operation + ':' + code, passed: true, inputHash: hash(input)});
  }
  const first = await service.query({action: 'calculate', operation: 'hero_stats', input: {heroId: heroes[0].id}}, context);
  const reused = await service.query({action: 'calculate', operation: 'hero_stats', input: {$result: first.resultId, path: '/input'}, fields: ['/output/raw']}, context);
  const stored = service.plans.getResult(actor.key, first.resultId); check('formal-result-reference', reused.value['/output/raw'], stored.output.raw, {resultId: first.resultId});
  await assert.rejects(service.query({action: 'calculate', operation: 'hero_stats', input: {$result: first.resultId, path: '/input'}}, {actor: {...actor, key: 'qq:user:other'}}), {code: 'result_not_found'});
  report.cases.push({name: 'private-reference-isolation', passed: true});
  report.passed = true;
} catch (error) {report.error = {code: error.code, message: String(error.message).slice(0, 12000), stack: error.stack?.slice(0, 2000)}; process.exitCode = 1;}
finally {
  await service?.stop(); report.sourceFiles = [...hashes].map(([file, sha256]) => ({file, sha256})); report.caseCount = report.cases.length;
  fs.mkdirSync(path.dirname(out), {recursive: true}); fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  if (report.passed) fs.rmSync(root, {recursive: true, force: true}); else report.diagnosticsRoot = root;
  console.log(JSON.stringify({passed: report.passed, cases: report.caseCount, evidence: out, error: report.error}));
}
