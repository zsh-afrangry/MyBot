// Re-runnable independent same-version comparisons. No network or production access here.
import assert from 'node:assert/strict';
import {heroStats, petStats, equipmentStats, enemyStats, breakPreview, counterPreview} from '../../plugins/kurumi-promilia/numeric.js';
import {capture, training, connectionForce} from '../../plugins/kurumi-promilia/probability.js';
import {productionRate, hatch, collection} from '../../plugins/kurumi-promilia/production.js';
import {progressionCost, progressionDefaults, sourceBudget} from '../../plugins/kurumi-promilia/progression.js';
import {ranch} from '../../plugins/kurumi-promilia/ranch.js';
import {damageHit, damageSequence, dedupeBuffs, ELEMENTS} from '../../plugins/kurumi-promilia/damage.js';
import {skillPresets, selectStages} from '../../plugins/kurumi-promilia/skills.js';
import {supportRules, soulEffects, battleEffects, damagePanel} from '../../plugins/kurumi-promilia/buffs.js';
import {resetCalendar} from '../../plugins/kurumi-promilia/calendar.js';

const clean = value => JSON.parse(JSON.stringify(value, (_, value) => typeof value === 'bigint' ? String(value) : value));
function numbers(value) {
  if (Array.isArray(value)) return value.map(numbers);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, child]) => typeof child === 'number' || child && typeof child === 'object').map(([key, child]) => [key, numbers(child)]));
  return typeof value === 'number' ? value : null;
}
const numericalPanel = panel => panel.rows.map(({id, total, black, green}) => ({id, total, black, green}));
const semanticBuffs = rows => clean(rows.map(({id, kind, value, scope, owner, maxStacks, group, element, categories, basis, stacks, alwaysOn, activation, nativeAttributes, requiresBroken, defaultOff, series}) =>
  ({id, kind, value, scope, owner, maxStacks, group, element, categories, basis, stacks, alwaysOn, activation, nativeAttributes, requiresBroken, defaultOff, series}))).sort((a, b) => a.id.localeCompare(b.id));
const semanticRules = rows => clean(rows.map(({id, kind, value, scope, maxStacks, group, elements, conversion, categories, requiresBroken, defaultStacks, sharedStacks}) =>
  ({id, kind, value, scope, maxStacks, group, elements, conversion, categories, requiresBroken, defaultStacks, sharedStacks})));
function semanticPreset(value) {
  if (Array.isArray(value)) return value.map(semanticPreset);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key, child]) => !['name', 'label', 'notes', 'gradeMultiplierNotes', 'incompleteReason', 'description'].includes(key) && child !== undefined).map(([key, child]) => [key, semanticPreset(child)]));
  return value;
}
export function numericCases({baseline, get, heroes, pets, damageRules, gradeRules, breakRules, calendarRules, captureData, trainingModel, check}) {
  const model = get('hero-loadout'), petModel = get('pet-attribute-model'), plan = get('progression-planner-v2'), prod = get('pet-production'), base = baseline.load(43201).__test;
  for (const detail of heroes) for (const level of [1, 40, detail.numeric.maxLevel]) {
    const rank = level === 1 ? 1 : detail.numeric.ranks.length, input = {level, rank, grade: 6, runeSlots: detail.numeric.ranks[rank - 1].runes.map(row => row.slot), favorability: 10, soul: {id: '', rank: 1, level: 1, grade: 0},
      equipment: Array.from({length: 5}, (_, i) => {const row = model.equipment.find(row => row.slot === i + 1); return {id: row.id, level: row.maxLevel, star: row.maxStar, quality: row.quality.at(-1).grade};})};
    check('hero:' + detail.id + ':' + level, numericalPanel(heroStats(detail.numeric, model, input)), numericalPanel(baseline.load(68834).nh(detail.numeric, model, input)), input);
  }
  for (const equipment of model.equipment) for (const level of [0, equipment.maxLevel]) for (const quality of equipment.quality) for (const profession of ['', equipment.professionMatch?.id].filter(value => value !== undefined)) {
    const input = {level, quality: quality.grade}; check(`equipment-main:${equipment.id}:${level}:${quality.grade}:${profession}`, equipmentStats(equipment, input, profession), baseline.load(68834).wD(equipment, input, profession), input);
  }
  for (const detail of pets) for (const mode of ['battle', 'arena']) for (const level of [1, 20, Math.min(80, detail.numeric.maxLevel)]) {
    const pulses = detail.petProgress.pulse.stages.flatMap(row => row.nodes);
    if (mode === 'arena' && !petModel.arena?.pets[detail.id]) continue;
    for (const pulseCount of [0, pulses.length]) for (const factorCount of [0, 3, 8]) {
      const input = {mode, level, pulseCount, potentials: {'1': 9, '3': 3, '5': 5, '7': 8, '229': 7, '230': 4}, factorIds: petModel.factors.filter(row => row.static).slice(0, factorCount).map(row => row.id), favorabilityLevel: 10,
        inheritanceEnabled: true, holder: {attack: 1234, defense: 300, hp: 5000}, catalogBonuses: [], surveyBonuses: []};
      const actual = petStats(detail.numeric, detail.petAttributeModel, petModel, pulses, input), expected = baseline.load(84357).f(detail.numeric, detail.petAttributeModel, petModel, pulses, input);
      const project = value => ({attributes: value.attributes.map(({id, total, base, bonus}) => ({id, total, base, bonus})), qualification: value.qualification, inherited: value.inherited});
      check(`pet:${detail.id}:${mode}:${level}:${pulseCount}:${factorCount}`, project(actual), project(expected), input);
    }
  }
  for (const target of captureData.targets.filter((_, i) => i % 11 === 0)) for (const profile of target.profiles) for (const level of [1, 20, 100]) for (const world of captureData.worldLevels) {
    const input = {targetId: target.id, profileId: profile.id, level, hp: Math.min(100, profile.hpMax ?? 100), world, force: 20, cake: world % 2 === 0, surveyLevel: world === 4 ? 10 : 1, attempts: [1, 3, 100]};
    const actual = capture(captureData, input), expected = baseline.capture.evaluate(captureData, input);
    check(`capture:${target.id}:${profile.id}:${level}:${world}`, actual.results.map(({base, expected, p95, guarantee}) => ({base, expected, p95, guarantee})), expected.map(({base, expected, p95, guarantee}) => ({base, expected, p95, guarantee})), input);
    actual.results.forEach((row, i) => {check(`capture-attempt:${target.id}:${profile.id}:${level}:${world}:${i}`, row.attempts.map(({attempt, probability, panel}) => ({attempt, probability, panel})), input.attempts.map(attempt => ({attempt, ...((value) => ({probability: value.probability, panel: value.panel}))(baseline.capture.attempt(expected[i].base, captureData.cards[i].parameters[profile.kind], world, attempt))})), input);});
  }
  for (const level of [1, 50, 100]) {
    const talentIds = captureData.forceModel.talents.map(row => row.id), row = captureData.forceModel.levels.find(row => row.level === level);
    if (row) check('connection-force:' + level, connectionForce(captureData, {level, talentIds}).total,
      captureData.forceModel.initial + row.cumulative + captureData.forceModel.talents.filter(row => row.requiredLevel <= level).reduce((sum, row) => sum + row.gain, 0), {level, talentIds});
  }
  const fraction = value => value ? {numerator: String(value.num), denominator: String(value.den)} : null;
  for (const species of Object.values(trainingModel.speciesById).filter((_, i) => i % 37 === 0)) for (const axisIndex of [0, 1, 5]) for (const current of [1, 3, 6, 9]) for (const donor of [5, 9]) for (const donorCount of [0, 1, 3, 8]) {
    const form = {petId: species.id ?? species.petId, axisIndex, current: Array(6).fill(current), donor: Array(6).fill(donor), goal: Array(6).fill(9), finite: true, donorCount};
    // Species IDs are keys in the public index, not necessarily repeated in each row.
    form.petId ??= Object.keys(trainingModel.speciesById).find(id => trainingModel.speciesById[id] === species);
    const actual = training(trainingModel, [form]).rows[0], expected = baseline.load(71690).D5(trainingModel, form);
    const projectPlan = value => value && {reachProbability: value.reachProbability, stopProbability: value.stopProbability, expectedTries: value.expectedTries, expectedSupply: value.expectedSupply, maxTries: value.maxTries, maxSupply: value.maxSupply, horizon: value.horizon};
    check(`training:${form.petId}:${axisIndex}:${current}:${donor}:${donorCount}`, {plan: projectPlan(actual.plan), singleReach: actual.singleReachProbability, outcomes: actual.singleStep.outcomes.map(row => ({rank: row.rank, probability: row.probability, exact: row.exact}))},
      {plan: projectPlan(expected.plan), singleReach: expected.singleReachProbability, outcomes: expected.singleStep.outcomes.map(row => ({rank: row.rank, probability: row.probability, exact: fraction(row.exact)}))}, form);
    if (actual.plan) check(`training-exact:${form.petId}:${axisIndex}:${current}:${donor}:${donorCount}`, actual.plan.exactExpectedSupply, fraction(expected.plan.exactExpectedSupply), form);
  }
  for (const profile of prod.profiles) for (const score of [1, 30, 100]) {
    const entries = [...prod.talents.filter(row => profile.laborIds.includes(row.laborId)).slice(0, 3), ...prod.technology.slice(0, 7), ...prod.worldBuildings.slice(0, 4)], context = {...profile.conditions};
    check(`production:${profile.id}:${score}`, numbers(productionRate(prod, score, profile, context, entries, 999)), numbers(baseline.load(49852).lT(prod, score, profile, context, entries, 999)), {profileId: profile.id, score});
    if (profile.id === 'hatching') for (const working of [true, false]) check(`hatch:${score}:${working}`, numbers(hatch(prod, score, context, entries, working)), numbers(baseline.load(49852).eT(prod, score, context, entries, working)), {score, working});
  }
  for (const module of ['hero', 'soulessence', 'equipment', 'pet', 'home']) for (const row of plan.catalog[module].slice(0, 5)) {
    const form = progressionDefaults(row, module); if (module === 'pet') {form.pulse = row.pulse.length; form.evolve = true;}
    const actual = progressionCost(plan, form), expected = baseline.load(31146).Kx(form, row, plan);
    check(`cost:${module}:${row.id}`, {...actual, warnings: []}, {...expected, warnings: []}, form);
    for (const config of [{}, {playerLevel: 50, maxDifficulty: 3, currentStamina: 100, staminaPotions: 2, dailyPurchases: 1}]) {
      const project = value => ({rows: value.rows, farms: value.farms.map(({id, runs, yields}) => ({id, runs, yields})), crafts: value.crafts.map(({key, count, quantity, seconds}) => ({key, count, quantity, seconds})), stamina: value.stamina, recoverySeconds: value.recoverySeconds, estimatedSeconds: value.estimatedSeconds, periodicSeconds: value.periodicSeconds, craftSeconds: value.craftSeconds});
      check(`budget:${module}:${row.id}:${config.playerLevel ?? 'default'}`, project(sourceBudget(plan, actual.costs, {}, {}, config)), project(baseline.load(31146).MV(plan, actual.costs, {}, {}, config)), {costs: actual.costs, config}, 1e-10);
    }
  }
  const ranchKeys = [...new Set(plan.ranch.pets.flatMap(row => row.outputs.map(row => row.key)))];
  for (const count of [1, 3, 7]) for (const slots of [0, 1, 3, 10]) {
    const needs = Object.fromEntries(ranchKeys.slice(0, count).map((key, i) => [key, 100 + 50 * i])), config = {slotMode: 'manual', slots, hoursPerDay: 10, minBatchMinutes: 60};
    const costs = Object.entries(needs).map(([key, quantity]) => ({kind: key.split(':')[0], id: key.split(':')[1], quantity}));
    const expected = baseline.load(31146).MV(plan, costs, {}, Object.fromEntries(Object.keys(needs).map(key => [key, 'ranch'])), {ranch: config}).ranch;
    const project = value => ({seconds: value.seconds, rows: value.rows, phases: value.phases, optimization: value.optimization});
    check(`ranch-union:${count}:${slots}`, numbers(project(ranch(plan.ranch, needs, config))), numbers(project(expected)), {needs, config}, 1e-9);
  }
  for (const facility of plan.homeCollection.facilities) for (const enabled of [true, false]) {
    const needs = Object.fromEntries(facility.products.map(row => [row.key, 50])), worker = plan.homeCollection.workers.find(row => row.labor.some(row => row.id === facility.laborId));
    const config = {facilities: {[facility.id]: {workerId: worker?.id, score: 65, hoursPerDay: 10, enabled, worldIds: facility.worldIds, technologyIds: plan.homeCollection.technology.map(row => row.id)}}};
    const project = value => ({rows: value.rows, seconds: value.seconds, produced: value.produced, facilities: value.facilities.map(({facilityId, score, active, hours, rates, rows}) => ({facilityId, score, active, hours, rates, rows}))});
    check(`collection:${facility.id}:${enabled}`, project(collection(plan.homeCollection, needs, config, 90)), project(baseline.load(28407).jZ(plan.homeCollection, needs, config, 90)), {needs, config}, 1e-10);
  }
  for (const detail of heroes) for (const grade of [0, 1, 4, 6]) {
    for (const skill of detail.skills) for (const level of skill.levels) check(`support:${skill.id}:${level.level}:${grade}`, semanticRules(supportRules(detail.id, skill.id, level.description, grade)), semanticRules(base.c(detail.id, skill.id, level.description, grade)), {heroId: detail.id, skillId: skill.id, level: level.level, grade});
    for (const row of model.heroes[detail.id].grades) check(`support-grade:${detail.id}:${row.grade}:${grade}`, semanticRules(supportRules(detail.id, 'grade:' + row.grade, row.description, grade)), semanticRules(base.c(detail.id, 'grade:' + row.grade, row.description, grade)), {heroId: detail.id, row: row.grade, grade});
    for (const skill of detail.skills) for (const level of skill.levels.filter((_, i, all) => [0, Math.floor(all.length / 2), all.length - 1].includes(i))) for (const bonded of detail.id === '101010' ? [false, true] : [false]) {
      const input = {id: skill.id, kind: skill.kind, description: level.description, groups: level.breakInfo?.damageDetails?.groups ?? [], grade, bonded, skillLevels: Object.fromEntries(detail.skills.map(row => [row.id, level.level]))};
      const actual = skillPresets(input, gradeRules), expected = baseline.load(72421).ty(input);
      check(`preset:${skill.id}:${level.level}:${grade}:${bonded}`, semanticPreset(actual), semanticPreset(expected), {id: skill.id, level: level.level, grade, bonded});
      for (let index = 0; index < actual.length; index++) if (actual[index].normalChain) for (const count of [1, 3, actual[index].normalChain.total].filter(count => count <= actual[index].normalChain.total))
        check(`stages:${skill.id}:${level.level}:${grade}:${bonded}:${count}`, semanticPreset(selectStages(actual[index], count)), semanticPreset(baseline.load(72421).L$(expected[index], count)), {id: skill.id, level: level.level, grade, bonded, count});
    }
  }
  for (const soul of model.souls) for (const grade of [0, 3, Math.max(...soul.grades.map(row => row.grade))]) {
    const heroId = Object.keys(model.heroes).find(id => soul.profession === '0' || model.heroes[id].profession === soul.profession); if (!heroId) continue;
    const chosen = new Map(), rows = [];
    for (const row of soul.grades.filter(row => row.grade <= grade).sort((a, b) => a.grade - b.grade)) chosen.set(row.slot, row);
    for (const row of chosen.values()) {
      const entry = model.entries[row.id]?.find(item => item.level === row.level); if (!entry) continue;
      (base.x[soul.id] ?? []).forEach((spec, index) => {
        const match = spec.pattern.exec(entry.description); if (!match) {assert(spec.optional); return;}
        rows.push({id: String(index), kind: spec.kind, value: Number(match[1] ?? match[2]), scope: spec.scope ?? 'self', maxStacks: spec.maxStacks ?? 1, group: `soul:${soul.id}:${index}`, element: spec.element, categories: spec.categories, basis: soul.id === '10217' ? 'DEF' : 'ATK', stacks: 1, owner: heroId, alwaysOn: spec.alwaysOn});
      });
    }
    const project = rows => clean(rows.map(({kind, value, scope, maxStacks, group, element, categories, basis, stacks, alwaysOn}) => ({kind, value, scope, maxStacks, group, element, categories, basis, stacks, alwaysOn})));
    check(`soul:${soul.id}:${grade}`, project(soulEffects(model, heroId, {soul: {id: soul.id, grade}})), project(dedupeBuffs(rows)), {heroId, soulId: soul.id, grade});
  }
  const detailMap = Object.fromEntries(heroes.map(row => [row.id, row])), sets = [...new Map(model.equipment.filter(row => row.set).map(row => [row.set.id, row.set])).values()];
  for (const detail of heroes) for (const grade of [0, 4, 6]) for (const set of [null, ...sets]) {
    const equipment = Array.from({length: 5}, (_, index) => {const row = set ? model.equipment.find(row => row.slot === index + 1 && row.set?.id === set.id) : null; return row ? {id: row.id, level: row.maxLevel, star: row.maxStar, quality: row.quality.at(-1).grade} : {id: '', level: 0, star: 1, quality: 1};});
    const panel = heroStats(detail.numeric, model, {level: 60, rank: 5, grade, equipment}), members = [{detail, panel}], input = {heroId: detail.id, config: panel.config};
    const actual = battleEffects(model, members), expected = base.ui(model, detailMap, {members: [{hero: detail.id, selection: panel.config, effectStacks: {}, skillLevels: {}}], buffs: [], disabledSeries: [], optedInSeries: []});
    check(`team:${detail.id}:${grade}:${set?.id ?? 'none'}`, semanticBuffs(actual.buffs), semanticBuffs(expected.buffs), input);
    check(`damage-panel:${detail.id}:${grade}:${set?.id ?? 'none'}`, damagePanel(panel).raw, base.j(expected.panels[0]), input);
  }
  for (const equipment of model.equipment) for (const amount of [undefined, 0, 1, 2, 5]) {
    const detail = heroes[0], selected = Array.from({length: 5}, () => ({id: '', level: 0, star: 1, quality: 1})); selected[equipment.slot - 1] = {id: equipment.id, level: equipment.maxLevel, star: equipment.maxStar, quality: equipment.quality.at(-1).grade};
    const effectStacks = amount === undefined ? {} : Object.fromEntries(equipment.entries.map(row => [`equipment:${detail.id}:skill:${row.id}:stacks`, amount]));
    const panel = heroStats(detail.numeric, model, {level: 60, rank: 5, equipment: selected}), actual = battleEffects(model, [{detail, panel, effectStacks}]);
    const expected = base.ui(model, detailMap, {members: [{hero: detail.id, selection: panel.config, effectStacks, skillLevels: {}}], buffs: [], disabledSeries: [], optedInSeries: []});
    check(`equipment-effects:${equipment.id}:${amount}`, semanticBuffs(actual.buffs), semanticBuffs(expected.buffs), {equipmentId: equipment.id, effectStacks});
  }
  for (let start = 0; start < heroes.length; start++) for (const setId of ['7', '8']) {
    const members = [0, 1, 4].map((offset, index) => {
      const detail = heroes[(start + offset) % heroes.length];
      const equipment = Array.from({length: 5}, (_, slot) => {
        const row = index === 0 ? model.equipment.find(row => row.slot === slot + 1 && row.set?.id === setId) : undefined;
        return row ? {id: row.id, level: row.maxLevel, star: row.maxStar, quality: row.quality.at(-1).grade} : {id: '', level: 0, star: 1, quality: 1};
      });
      const soul = model.souls.find(row => row.id === '10018'), panel = heroStats(detail.numeric, model, {level: 60, rank: 5, grade: 6, equipment,
        soul: {id: soul.id, rank: 1, level: 1, grade: 0}});
      return {detail, panel, effectStacks: {'soul:10018:0': index === 1 ? 0 : 4}, skillLevels: {}, ...(index ? {setId: index === 1 ? '11' : '12', setPieces: 4} : {})};
    });
    const actual = battleEffects(model, members), expected = base.ui(model, detailMap, {members: members.map(member => ({hero: member.detail.id, selection: member.panel.config, effectStacks: member.effectStacks, skillLevels: member.skillLevels, setId: member.setId, setPieces: member.setPieces})), buffs: [], disabledSeries: [], optedInSeries: []});
    check(`team-union:${start}:${setId}`, semanticBuffs(actual.buffs), semanticBuffs(expected.buffs), {heroIds: members.map(row => row.detail.id), setId});
    const baseAction = {basis: 'ATK', ratio: 200, hits: 1, type: 'normal', element: '雷', category: '星鸣技', part: 100, advantage: 0, broken: true, canCrit: true, buffs: []};
    const actions = [{...baseAction, id: 'enter', hits: 0, trigger: 'enter'}, {...baseAction, id: 'a', consumeOptions: [{element: '雷', max: 2, perMarkHit: true}], markGains: {'雷': 2}},
      {...baseAction, id: 'b', delaySeconds: 1, consumeOptions: [{element: '雷', max: 2, perMarkHit: true}], markGains: {'雷': 2}}, {...baseAction, id: 'expired', delaySeconds: 30},
      {...baseAction, id: 'exit', hits: 0, trigger: 'exit'}, {...baseAction, id: 'blocked'}, {...baseAction, id: 'reenter', trigger: 'enter'}];
    const primary = damagePanel(members[0].panel), target = {defense: 500, level: 70, elementResistance: 10, resistance: 0, suppression: true, pursuitStacks: 4};
    const enabled = actual.series.map(row => row.id), expectedEnabled = [...new Set(expected.buffs.map(row => row.series || row.group || row.id))];
    const project = value => ({totals: value.totals, rows: value.rows.map(row => ({normal: row.normal, critical: row.critical, expected: row.expected, before: row.before, after: row.after, consumed: row.consumed, blocked: row.blocked, active: row.active,
      parts: row.parts.map(({normal, critical, expected, factors}) => ({normal, critical, expected, factors}))})), seriesImpacts: value.seriesImpacts.map(({id, selected, without, withBuff, increase, percent}) => ({id, selected, without, withBuff, increase, percent})).sort((a, b) => a.id.localeCompare(b.id))});
    check(`team-timeline:${start}:${setId}`, project(damageSequence(actions, primary, actual.buffs, actual.sources, target, damageRules, enabled, {'雷': 5})),
      project(base.W(actions, primary, expected.buffs, expected.sources, target, expectedEnabled, {'雷': 5})), {heroIds: members.map(row => row.detail.id), actions, target});
  }
  const enemy = get('details_enemy_300032').enemyStats;
  for (const level of [1, Math.min(50, enemy.maxLevel), enemy.maxLevel]) for (const players of [1, 2, 3]) for (const preset of [undefined, ...enemy.presets.slice(0, 3)]) {
    const input = {level, players, presetId: preset?.id}, actual = enemyStats(enemy, input), row = enemy.levels.find(row => row.level === level);
    const expected = Object.fromEntries([['attack', '1'], ['defense', '3'], ['hp', '5'], ['weaknessPoint', '201']].map(([key, id]) => [key, baseline.enemy.stat(row[key], preset, players, id)]));
    check(`enemy:${level}:${players}:${preset?.id ?? 'none'}`, Object.fromEntries(Object.keys(expected).map(key => [key, actual[key]])), expected, input);
  }
  const panel = heroStats(heroes[0].numeric, model, {level: 60, rank: 5, grade: 6}); panel.raw['229'] = 1234; panel.raw['29'] = 1070; panel.raw['8'] = 17880;
  const buffs = ['statPercent', 'statFlat', 'damage', 'element', 'independent', 'critRate', 'critDamage', 'penetration', 'flatPenetration', 'defenseReduction', 'elementVulnerability', 'vulnerability', 'overloadPercent', 'overload', 'overloadDamage', 'overloadCrit', 'breakVulnerability'].map((kind, i) => ({id: kind, group: kind, source: 'manual', name: kind, scope: 'team', basis: 'ATK', value: i + 1, stacks: 2, maxStacks: 5, kind, series: kind}));
  const target = {defense: 666, level: 80, elementResistance: 20, resistance: 10, suppression: true, pursuitStacks: 6};
  for (const type of ['normal', 'overload', 'true']) for (const basis of ['ATK', 'DEF', 'MAXHP']) for (const broken of [false, true]) for (const enemyId of [undefined, '311005', '320013', '999999']) {
    const action = {id: 'test', name: 'test', type, basis, ratio: 123.456, hits: 3, element: '火', category: '星决技', part: 125, advantage: -1, broken, canCrit: true, buffs: buffs.map(row => row.id)}, chosen = {...target, enemyId};
    const {breakProfile: actualProfile, ...actual} = damageHit(action, panel, buffs, ['manual'], chosen, damageRules), {breakProfile: expectedProfile, ...expected} = base.D(action, panel, buffs, ['manual'], chosen);
    check(`hit:${type}:${basis}:${broken}:${enemyId}`, actual, expected, {action, target: chosen});
    const {label, warning, ...expectedBare} = expectedProfile; delete actualProfile.warning;
    check(`break-profile:${type}:${basis}:${broken}:${enemyId}`, actualProfile, expectedBare, chosen);
  }
  for (const type of ['normal', 'overload', 'true']) for (const hits of [0, 1, 5]) for (const ratio of [0, .005, 3333.123]) {
    const action = {id: 'edge', name: 'edge', type, basis: 'ATK', ratio, hits, element: '无', category: '其他', part: 0, advantage: 0, broken: false, canCrit: false, buffs: []};
    const project = value => ({normal: value.normal, critical: value.critical, expected: value.expected, unrounded: value.unrounded, factors: value.factors});
    check(`hit-edge:${type}:${hits}:${ratio}`, project(damageHit(action, panel, [], [], target, damageRules)), project(base.D(action, panel, [], [], target)), action);
  }
  for (const element of ELEMENTS) for (const perMarkHit of [true, false]) {
    const action = {id: 'a', name: '技能', type: 'normal', basis: 'ATK', ratio: 300, hits: 2, element: '火', category: '星鸣技', part: 100, advantage: 1, broken: true, canCrit: true, buffs: [], consumeOptions: [{element, max: 5, perMarkHit}]};
    const actions = [action, {...action, id: 'b', delaySeconds: 5, markGains: {[element]: 4}}, {...action, id: 'c', delaySeconds: 2}, {...action, id: 'd', delaySeconds: 16}], enabled = buffs.map(row => row.series);
    const project = value => ({totals: value.totals, rows: value.rows.map(row => ({normal: row.normal, critical: row.critical, expected: row.expected, before: row.before, after: row.after, consumed: row.consumed, blocked: row.blocked, parts: row.parts.map(({normal, critical, expected, factors}) => ({normal, critical, expected, factors}))}))});
    check(`marks:${element}:${perMarkHit}`, project(damageSequence(actions, panel, buffs, ['manual'], target, damageRules, enabled, {[element]: 5}, false)), project(base.W(actions, panel, buffs, ['manual'], target, enabled, {[element]: 5}, false)), actions);
  }
  for (const deficit of [0, 1, 70, 110]) for (const amount of [0, .5, 1.5, 2.5, 123456.789]) for (const minClamp of [-1, 10]) {
    const input = {breakPercent: 100, breakValue: amount, suppressionEnabled: true, levelDeficit: deficit, minClamp, maxClamp: 200, currentRemainingStance: 200};
    const project = value => ({unpressedRaw: value.unpressedRaw, unclampedRaw: value.unclampedRaw, rawDeduction: value.rawDeduction, estimatedDeduction: value.estimatedDeduction, suppressionFactor: value.suppressionFactor, remainingStancePreview: value.remainingStancePreview});
    check(`break:${deficit}:${amount}:${minClamp}`, project(breakPreview(breakRules, input)), project(baseline.load(85686).Jp(input)), input);
  }
  for (const hero of breakRules.S$.heroes) for (const maxStance of [0, 1, 1234]) {
    const input = {heroId: String(hero.heroId), maxStance, absorptionMultiplier: .5}, project = value => ({ratioRaw: value.ratioRaw, maxStance: value.maxStance, baseDeductionRaw: value.baseDeductionRaw, estimatedDeduction: value.estimatedDeduction});
    check(`counter:${hero.heroId}:${maxStance}`, project(counterPreview(breakRules, input)), project(baseline.load(85686).T0(input)), input);
  }
  for (const at of ['2026-12-01T03:59:59+08:00', '2026-12-01T04:00:00+08:00', '2026-12-07T04:00:00+08:00', '2028-02-29T23:00:00+08:00', '2026-12-31T23:59:59Z']) for (const period of ['daily', 'weekly', 'monthly']) for (const firstMonthSkip of [false, true]) {
    const input = {at, period, firstMonthSkip}, actual = resetCalendar(calendarRules, input), next = period === 'daily' ? baseline.load(50571).HA(new Date(at)) : baseline.load(51765).Kq(Date.parse(at), period, period === 'weekly' ? calendarRules.oI : calendarRules.a7, firstMonthSkip).nextReset;
    check(`calendar:${at}:${period}:${firstMonthSkip}`, actual.nextReset, next, input);
  }
  return {model, panel, detailMap};
}
