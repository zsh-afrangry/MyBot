// Capture follows the published float32 order; training uses exact rational dynamic programming.
import {fail, integer, number} from './policy.js';
import {f32} from './numeric.js';
export function capturePanel(percent) {
  let value = f32(percent); if (value >= 100) return 100;
  value = Math.max(0, Math.min(100, f32((value < 1 ? Math.max(1, Math.floor(f32(f32(100 * value) + 0.5))) : Math.floor(f32(f32(100 * value) + 0.5))) / 100)));
  return value >= 1 ? Math.min(100, Number((Math.floor(10 * value + 0.5) / 10).toFixed(1))) : Number((Math.floor(100 * value + 0.5) / 100).toFixed(2));
}
export function captureAttempt(base, parameters, world, attempt) {
  const index = world - 1, failureCount = attempt - 1;
  let percent = base.percent, reason = attempt === 1 && percent >= 100 ? 'base' : 'growth';
  if (failureCount >= parameters.start[index]) {
    if (parameters.guarantee[index] > 0 && attempt >= parameters.guarantee[index]) {percent = 100; reason = 'configured-limit';}
    else if (percent > 0) percent = f32(percent * f32(Math.pow(f32(parameters.up[index] / 10000), failureCount - parameters.start[index] + 1)));
  }
  return {probability: Math.max(0, Math.min(1, percent / 100)), panel: capturePanel(percent), reason};
}
export function capture(data, input) {
  const {targetId, profileId, level, hp, world, force, cake = false, surveyLevel = 1, cardIds, attempts = []} = input;
  const target = data.targets.find(row => row.id === targetId), profile = target?.profiles.find(row => row.id === profileId);
  if (!target || !profile) fail('unknown_capture_target');
  integer(level, 1, 100); number(hp, 0, 100); integer(world, 1, 4); integer(force, data.forceModel.min, data.forceModel.max); integer(surveyLevel, 1, 10);
  if (typeof cake !== 'boolean' || !Array.isArray(attempts) || attempts.length > 100) fail('invalid_input');
  for (const attempt of attempts) integer(attempt, 1, 10000);
  // The public card key is numeric in this version; the formal ID contract is
  // string-only. Compare its exact string representation, never the itemId.
  if (cardIds !== undefined && (!Array.isArray(cardIds) || !cardIds.length || cardIds.length > 10 || new Set(cardIds).size !== cardIds.length
    || cardIds.some(id => typeof id !== 'string' || !data.cards.some(row => String(row.id) === id)))) fail('invalid_card');
  if (!data.worldLevels.includes(world)) fail('invalid_world_level');
  if (profile.hpMax !== null && hp > profile.hpMax + 1e-8) return {blocked: true, hpMax: profile.hpMax, results: [], notice: '目标实例的血量门槛尚未满足，未进行概率试算。'};
  const results = data.cards.filter(row => !cardIds || cardIds.includes(String(row.id))).map(card => {
    const ability = card.ability + (cake ? data.constants.food : 0), survey = target.survey[surveyLevel - 1];
    const difficulty = level + 1 + Math.trunc(f32(f32(f32(100 * f32(hp / 100)) * target.h) / 10000)) - survey;
    const boundary = f32(data.constants.boundary / 10000);
    const shape = ability > difficulty ? Math.max(boundary, f32(1 - f32(0.5 * f32((difficulty + level) / ability))))
      : ability < level ? f32(f32(1 - f32(difficulty / data.constants.maxDifficulty)) * boundary)
        : f32(f32(f32((ability - level) * (ability - level)) / (2 * (difficulty - level) * ability + 1)) + boundary);
    const initial = f32(f32(target.c * shape) / 10000);
    let influence, probability;
    if (force >= level) {influence = Math.min(f32(force / level), f32(data.constants.maxInfluence / 10000)); probability = f32(initial * influence);}
    else {const decay = data.decay[profile.kind][level - force]; if (decay === undefined) fail('model_data_missing'); influence = decay / 10000; probability = f32(f32(initial * decay) / 10000);}
    const base = {percent: f32(100 * Math.min(probability, 1)), difficulty, shape, influence, ability, survey};
    const parameters = card.parameters[profile.kind], index = world - 1, cap = Math.max(parameters.start[index] + 1, parameters.guarantee[index]);
    if (parameters.guarantee[index] <= 0 || cap > 10000) fail('adapter_update_required');
    let logRemaining = 0, expected = 0, compensation = 0, p95 = 0, guarantee = 0, guaranteeReason = '';
    for (let attempt = 1; attempt <= cap; attempt++) {
      const term = Math.exp(logRemaining) - compensation, sum = expected + term;
      compensation = sum - expected - term; expected = sum;
      const result = captureAttempt(base, parameters, world, attempt);
      logRemaining += Math.log1p(-result.probability);
      if (!p95 && logRemaining <= Math.log(0.05)) p95 = attempt;
      if (result.probability >= 1) {guarantee = attempt; guaranteeReason = result.reason; break;}
    }
    if (!p95 || !guarantee) fail('adapter_update_required');
    return {card: {id: card.id, name: card.name, itemId: card.itemId}, base, expected, p95, guarantee, guaranteeReason,
      firstPanel: capturePanel(base.percent), attempts: attempts.map(attempt => ({attempt, ...captureAttempt(base, parameters, world, attempt)}))};
  });
  return {blocked: false, target: {id: target.id, name: target.name}, profile, input, results, modelVersion: data.version,
    notice: '同版Wiki默认模拟；实际首投概率用results[].base.percent按两位小数展示，firstPanel仅是面板按分段精度舍入的显示值，不能补零冒充实际概率；attempts[].probability为0–1实际概率，panel同样仅为显示。保留float32运算与面板舍入。固定成功、区域修正、图志和保底的完整作用顺序未经服务器实测，未擅自并入公式。'};
}
export function connectionForce(data, {level, talentIds = []}) {
  const row = data.forceModel.levels.find(item => item.level === level); if (!row || !Array.isArray(talentIds) || talentIds.length > 100) fail('invalid_input');
  if (talentIds.some(id => !data.forceModel.talents.some(item => item.id === id))) fail('invalid_talent');
  const talentGain = data.forceModel.talents.filter(item => talentIds.includes(item.id) && level >= item.requiredLevel).reduce((sum, item) => sum + item.gain, 0);
  return {initial: data.forceModel.initial, levelGain: row.cumulative, talentGain, total: data.forceModel.initial + row.cumulative + talentGain};
}
function rational(num, den = 1n) {
  num = BigInt(num); den = BigInt(den); if (den === 0n) fail('invalid_response');
  if (den < 0n) {num = -num; den = -den;}
  let a = num < 0n ? -num : num, b = den;
  while (b) [a, b] = [b, a % b];
  return {num: num / (a || 1n), den: den / (a || 1n)};
}
const sum = (a, b) => rational(a.num * b.den + b.num * a.den, a.den * b.den);
const multiply = (a, b) => rational(a.num * b.num, a.den * b.den);
const numeric = value => Number(value.num * 1000000000000n / value.den) / 1e12;
const exact = value => ({numerator: String(value.num), denominator: String(value.den)});
function trainingOutcomes(model, rarity, current, donor) {
  const weights = model.weightsByRarity[String(rarity)]?.[String(current)];
  if (!weights || weights.length !== 9) return {status: 'no-weights', outcomes: []};
  if (weights.some((weight, i) => !Number.isInteger(weight) || weight < 0 || (i < current && weight > 0))) return {status: 'data-pending', outcomes: []};
  const total = weights.slice(current - 1, donor).reduce((a, b) => a + b, 0);
  if (total <= 0) return {status: 'no-weights', outcomes: []};
  const outcomes = [];
  for (let rank = current + 1; rank <= donor; rank++) if (weights[rank - 1] > 0) {
    const probability = rational(weights[rank - 1], total);
    outcomes.push({rank, label: model.rankLabels[rank - 1], weight: weights[rank - 1], probability: numeric(probability), fraction: probability});
  }
  return {status: outcomes.length ? 'ok' : 'no-weights', outcomes, weightSum: total};
}
export function training(model, forms) {
  if (model.schemaVersion !== 'azpr-pet-training/2' || model.ruleset !== 'fixed-donor-client-preview-v1' || model.rankLabels.length !== 9 || model.dimensions.length !== 6) fail('adapter_update_required');
  if (!Array.isArray(forms) || !forms.length || forms.length > 100) fail('invalid_input');
  let expectedTries = rational(0), expectedSupply = rational(0), maxTries = 0, maxSupply = 0, readyCount = 0, limitedCount = 0;
  const rows = forms.map(form => {
    integer(form.axisIndex, 0, 5);
    for (const key of ['current', 'donor', 'goal']) {
      if (!Array.isArray(form[key]) || form[key].length !== 6) fail('invalid_input');
      for (const rank of form[key]) if (rank !== null) integer(rank, 1, 9);
    }
    if (form.finite && form.donorCount !== null) integer(form.donorCount, 0, 999);
    const species = model.speciesById[form.petId], dimension = model.dimensions[form.axisIndex];
    if (!species) fail('unknown_training_species');
    const current = form.current[form.axisIndex], donor = form.donor[form.axisIndex], goal = form.goal[form.axisIndex];
    const costs = model.costByRarity[String(species.rarity)], recommended = species.recommendedAttributeIds.includes(dimension.attributeId), cost = costs?.[recommended ? 'recommended' : 'other'];
    const targetMet = current !== null && goal !== null && current >= goal;
    const single = current !== null && donor !== null && current < 9 && donor > current ? trainingOutcomes(model, species.rarity, current, donor) : {status: 'invalid', outcomes: []};
    const singleReach = single.outcomes.filter(row => goal !== null && row.rank >= goal).reduce((out, row) => sum(out, row.fraction), rational(0));
    const base = {petId: form.petId, axisIndex: form.axisIndex, dimension, costPerTry: cost ?? null, targetMet,
      singleReachProbability: single.status === 'ok' && goal !== null && !targetMet ? numeric(singleReach) : null,
      singleStep: {...single, outcomes: single.outcomes.map(({fraction, ...row}) => ({...row, exact: exact(fraction)}))}};
    if (cost === undefined || goal === null || current === null || (!targetMet && (single.status !== 'ok' || (form.finite && form.donorCount === null)))) {
      return {...base, status: single.status === 'data-pending' ? 'data-pending' : 'needs-input', plan: null};
    }
    const memo = new Map();
    const evaluate = (rank, remaining) => {
      if (rank >= goal) return {reach: rational(1), tries: rational(0), worst: 0};
      if (!remaining) return {reach: rational(0), tries: rational(0), worst: 0};
      const key = `${rank}:${remaining}`; if (memo.has(key)) return memo.get(key);
      const next = trainingOutcomes(model, species.rarity, rank, donor);
      if (next.status === 'data-pending') fail('training_data_pending');
      if (next.status !== 'ok') return {reach: rational(0), tries: rational(0), worst: 0};
      let reach = rational(0), tries = rational(1), worst = 0;
      for (const outcome of next.outcomes) {
        const child = evaluate(outcome.rank, remaining - 1);
        reach = sum(reach, multiply(outcome.fraction, child.reach)); tries = sum(tries, multiply(outcome.fraction, child.tries)); worst = Math.max(worst, child.worst);
      }
      const value = {reach, tries, worst: worst + 1}; memo.set(key, value); return value;
    };
    const result = evaluate(current, form.finite ? Math.min(8, form.donorCount) : 8), supply = multiply(result.tries, rational(cost));
    const reached = result.reach.num === result.reach.den;
    readyCount++; if (!reached) limitedCount++;
    expectedTries = sum(expectedTries, result.tries); expectedSupply = sum(expectedSupply, supply); maxTries += result.worst; maxSupply += result.worst * cost;
    return {...base, status: 'ready', plan: {reachProbability: numeric(result.reach), stopProbability: numeric(rational(result.reach.den - result.reach.num, result.reach.den)),
      expectedTries: numeric(result.tries), expectedSupply: numeric(supply), exactExpectedTries: exact(result.tries), exactExpectedSupply: exact(supply), exactReach: exact(result.reach),
      maxTries: result.worst, maxSupply: result.worst * cost, horizon: reached ? 'goal' : 'untilStop'}};
  });
  return {rows, summary: {rowCount: forms.length, readyCount, issueCount: forms.length - readyCount, limitedCount, expectedTries: numeric(expectedTries), expectedSupply: numeric(expectedSupply),
    expectedSupplyCeil: Number((expectedSupply.num + expectedSupply.den - 1n) / expectedSupply.den), maxTries, maxSupply, exactExpectedSupply: exact(expectedSupply), horizon: limitedCount ? 'untilStop' : 'goal'},
    ruleset: model.ruleset, materialKey: model.material.key, notice: '固定陪练档位的客户端本地预览，不是个体真实账号记录或游戏官方概率；达到目标与陪练耗尽是不同终点。'};
}
