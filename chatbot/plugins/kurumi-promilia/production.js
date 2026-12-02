// Home production formulas expressed against public typed data, never executable website code.
import {fail, integer, number} from './policy.js';
import {f32} from './numeric.js';

export function matchingEffects(entry, conditions) {
  return entry.effects.filter(effect => {
    const checks = effect.conditions.map(([key, value]) => !value || conditions[key] === value);
    return !checks.length || (effect.conditionLogic === 1 ? checks.every(Boolean) : checks.some(Boolean));
  });
}
export function combine(values, algorithm) {
  if (algorithm === 3) return values.reduce((a, b) => a + b, 0);
  if (algorithm === 5) return values.reduce((a, b) => (1 + a) * (1 + b) - 1, 0);
  if (algorithm === 6) return 1 - values.reduce((a, b) => a * (1 - b), 1);
  if (algorithm === 7) return values.length ? Math.min(...values) : 0;
  return null;
}
export function productionRate(model, score, profile, conditions, entries, baseSeconds = null) {
  const raw = model.scores.find(row => row.id === score)?.[profile.field];
  if (!Number.isFinite(raw)) return null;
  const reduction = raw / 10000, values = new Map(), active = [], ignored = [];
  for (const entry of entries) {
    const matched = matchingEffects(entry, conditions);
    (matched.length ? active : ignored).push(entry);
    for (const effect of matched) {
      const buff = model.buffs[effect.buffId];
      if (!buff || !effect.params.length) continue;
      const list = values.get(effect.buffId) ?? [];
      list.push(effect.params[0] / (buff.type === 2 ? 10000 : 1)); values.set(effect.buffId, list);
    }
  }
  const extras = values.has(profile.buffId) ? combine(values.get(profile.buffId), model.buffs[profile.buffId]?.algorithm) : 0;
  if (extras === null) return {reduction, active, ignored, unsupported: true};
  const combined = reduction + extras, double = combine(values.get('2004') ?? [], model.buffs['2004']?.algorithm) ?? 0;
  const halfTimeChance = profile.id === 'watering' ? Math.min(1, combine(values.get('1043') ?? [], model.buffs['1043']?.algorithm) ?? 0) : 0;
  const nominalRatio = profile.mode === 'time' ? (1 - combined) * (1 - halfTimeChance / 2) : null;
  let timeRatio = nominalRatio, effectiveSeconds = null;
  if (timeRatio !== null && Number.isFinite(baseSeconds) && baseSeconds > 0) {
    effectiveSeconds = Math.floor(Math.max((profile.id.startsWith('production-') ? model.limits.productionSeconds : 1) ?? 1, baseSeconds * timeRatio));
    timeRatio = effectiveSeconds / baseSeconds;
  }
  return {reduction, extras, combined, baseEfficiency: profile.mode === 'time' ? (reduction < 1 ? 1 / (1 - reduction) - 1 : null) : reduction,
    efficiency: timeRatio !== null && timeRatio > 0 ? (1 + double) / timeRatio - 1 : null, timeRatio, nominalRatio, effectiveSeconds,
    double, halfTimeChance, active, ignored, effects: [...values].map(([id, raw]) => ({id, value: combine(raw, model.buffs[id]?.algorithm), raw}))};
}
export function hatch(model, score, conditions, entries, working = true) {
  const spec = model.hatching, row = model.scores.find(item => item.id === score);
  if (!spec || !row || !Number.isFinite(row.EggTimeReduct)) fail('model_data_missing');
  const active = [], ignored = [], regular = {}, world = {};
  for (const entry of entries) {
    const effects = matchingEffects(entry, conditions);
    if ((!working && entry.laborId) || !effects.length) {ignored.push(entry); continue;}
    active.push(entry);
    const target = entry.sourceKind === 'worldBuilding' ? world : regular;
    for (const effect of effects) {
      const buff = model.buffs[effect.buffId]; if (!buff || !effect.params.length) continue;
      if (['4001', '4002'].includes(effect.buffId) && buff.algorithm !== 3) fail('adapter_update_required');
      target[effect.buffId] = f32((target[effect.buffId] ?? 0) + f32(effect.params[0] / (buff.type === 2 ? 10000 : 1)));
    }
  }
  const percentReduction = f32((regular['4002'] ?? 0) + (world['4002'] ?? 0)), fixedSeconds = f32((regular['4001'] ?? 0) + (world['4001'] ?? 0));
  const baseSeconds = spec.baseSeconds, reduced = f32(baseSeconds - f32(baseSeconds * f32(row.EggTimeReduct / 10000)));
  const scoreReduction = working ? (baseSeconds - reduced) / baseSeconds : 0, combined = percentReduction + scoreReduction;
  const beforeFloor = baseSeconds * (1 - combined) - fixedSeconds, finalSeconds = Math.max(spec.minimumSeconds, Math.floor(beforeFloor));
  return {baseSeconds, minimumSeconds: spec.minimumSeconds, finalSeconds, beforeFloor, secondsSaved: baseSeconds - finalSeconds,
    percentReduction, scoreReduction, fixedSeconds, combined, baseEfficiency: row.EggTimeReduct < 10000 ? 1 / (1 - row.EggTimeReduct / 10000) - 1 : null,
    percentEfficiency: combined < 1 ? 1 / (1 - combined) - 1 : null, efficiency: baseSeconds / finalSeconds - 1, active, ignored,
    effects: [...new Set([...Object.keys(regular), ...Object.keys(world)])].map(id => ({id, value: f32((regular[id] ?? 0) + (world[id] ?? 0)), raw: []}))};
}
export function production(model, input) {
  const {profileId, score = 1, talentIds = [], technologyIds = [], worldBuildingIds = [], conditions = {}, playerLevel = 100, baseSeconds = null, working = true} = input;
  integer(score, 1, 100); integer(playerLevel, 1, 100);
  if (baseSeconds !== null) number(baseSeconds, 0, 1e9);
  const profile = model.profiles.find(row => row.id === profileId); if (!profile) fail('unknown_profile');
  // Hatching has a source-owned base; accepting this unused generic parameter
  // would persist a supposed override that was never part of the calculation.
  if (profileId === 'hatching' && baseSeconds !== null) fail('hatching_base_seconds_fixed');
  if (!working && profileId !== 'hatching') fail('invalid_input');
  const selected = (rows, ids) => {
    if (!Array.isArray(ids) || ids.length > 100 || new Set(ids).size !== ids.length) fail('invalid_input');
    return ids.map(id => {const row = rows.find(item => item.id === id); if (!row) fail('unknown_production_effect'); return row;});
  };
  const talents = selected(model.talents, talentIds);
  if (talents.some(row => !profile.laborIds.includes(row.laborId))) fail('invalid_labor');
  const tech = selected(model.technology, technologyIds), locked = tech.filter(row => row.requiredPlayerLevel > playerLevel);
  const entries = [...(working ? talents : []), ...tech.filter(row => row.requiredPlayerLevel <= playerLevel), ...selected(model.worldBuildings, worldBuildingIds)];
  const context = {...profile.conditions, '2024': '1', '2023': '1', '1021': '1', ...conditions};
  const result = profileId === 'hatching' ? hatch(model, score, context, entries, working) : productionRate(model, score, profile, context, entries, baseSeconds);
  if (!result) fail('model_data_missing');
  return {...result, profileId, locked, notice: '同版Wiki家园本地预览；条件不匹配或未解锁的效果不计入。非实际库存或已派驻状态。'};
}
const facilityConditions = facility => ({...facility.profile.conditions, '2036': `${facility.id}01`});
export function collectionFacilities(model, key) {
  return model.facilities.filter(facility => facility.products.some(row => row.key === key)
    || model.world.some(row => facility.worldIds.includes(row.id) && row.entries.some(entry => entry.products.some(product => product.key === key)))
    || model.technology.some(row => (row.products ?? []).some(product => product.key === key) && matchingEffects(row, facilityConditions(facility)).length));
}
export function collection(model, needs, config = {}, playerLevel = 1) {
  const facilities = model.facilities.map(facility => {
    const input = config.facilities?.[facility.id] ?? {}, context = facilityConditions(facility);
    const worker = model.workers.find(row => row.id === input.workerId && row.labor.some(labor => labor.id === facility.laborId));
    const working = Boolean(worker) && input.working !== false && input.enabled !== false;
    const score = working ? Math.max(1, Math.min(100, Math.floor(Number(input.score) || worker.labor.find(row => row.id === facility.laborId).min))) : 0;
    const talent = model.production.talents.find(row => row.id === input.talentId && row.laborId === facility.laborId && worker?.talentGroups.some(group => group.id === row.groupId && row.level >= group.min && row.level <= group.max));
    const technologies = model.technology.filter(row => input.technologyIds?.includes(row.id)), tech = technologies.filter(row => row.requiredPlayerLevel <= playerLevel);
    const worlds = model.world.filter(row => facility.worldIds.includes(row.id) && input.worldIds?.includes(row.id));
    const products = new Map(facility.products.map(row => [row.id, {...row, origin: 'base', worldId: ''}]));
    for (const world of worlds) for (const entry of world.entries) if (matchingEffects(entry, context).length) for (const row of entry.products) {
      if (!products.has(row.id)) products.set(row.id, {...row, origin: entry.kind, worldId: world.id});
    }
    for (const entry of tech) if (matchingEffects(entry, context).length) for (const row of entry.products ?? []) {
      if (!products.has(row.id)) products.set(row.id, {...row, origin: 'technology', worldId: entry.id});
    }
    const entries = [...(working && talent ? [talent] : []), ...tech], ratesModel = {...model.production, scores: [...model.production.scores, {id: 0, GatherTimeReduct: 0}]};
    const hours = Math.max(0, Math.min(24, Number(input.hoursPerDay ?? 24))), active = input.enabled !== false && (!facility.needsWorker || working) && hours > 0;
    const byKey = new Map(), used = new Set();
    for (const product of products.values()) {
      const conditions = {...context, '2024': product.element}, rate = productionRate(ratesModel, score, facility.profile, conditions, entries);
      const multiplier = rate?.timeRatio > 0 ? (1 + (rate.double || 0)) / rate.timeRatio : null;
      const row = byKey.get(product.key) ?? {key: product.key, basePerDay: 0, worldPerDay: 0, technologyPerDay: 0, perDay: 0, sources: [], unsupported: false};
      row[product.origin === 'base' ? 'basePerDay' : product.origin === 'technology' ? 'technologyPerDay' : 'worldPerDay'] += product.perDay;
      row.perDay += active && multiplier !== null ? product.perDay * multiplier * hours / 24 : 0;
      row.sources.push({...product, multiplier}); row.unsupported ||= multiplier === null; byKey.set(product.key, row);
      for (const entry of entries) if (matchingEffects(entry, conditions).some(effect => [facility.profile.buffId, '2004'].includes(effect.buffId)) || entry.products?.some(item => products.has(item.id))) used.add(entry.id);
    }
    return {facilityId: facility.id, facility, worker, working, score, active, hours, selectedWorld: worlds.map(row => row.id), rows: [...byKey.values()],
      rates: Object.fromEntries([...byKey].map(([key, row]) => [key, row.perDay / 86400])),
      ignored: entries.filter(row => !used.has(row.id)).map(({id, name, description}) => ({id, name, description})),
      locked: technologies.filter(row => row.requiredPlayerLevel > playerLevel).map(({id, name, requiredPlayerLevel}) => ({id, name, requiredPlayerLevel})),
      notes: [...(facility.needsWorker && !working ? ['未派驻符合工种的奇波，当前不计采集产出。'] : []), ...(input.enabled === false ? ['设施未启用。'] : []), ...(!hours ? ['每日有效采集时长为0。'] : [])]};
  });
  const groups = new Map(), unresolved = [], produced = {}, rows = [], plans = [];
  for (const [key, quantity] of Object.entries(needs)) {
    const options = collectionFacilities(model, key).map(row => facilities.find(item => item.facilityId === row.id));
    const selected = options.find(row => row.facilityId === config.assignments?.[key]) ?? options.sort((a, b) => (b.rates[key] || 0) - (a.rates[key] || 0) || a.facilityId.localeCompare(b.facilityId))[0];
    if (!selected) {unresolved.push({key, quantity, reason: '未配置可靠采集设施关联'}); continue;}
    const group = groups.get(selected.facilityId) ?? []; group.push({key, quantity}); groups.set(selected.facilityId, group);
  }
  for (const [id, needs] of groups) {
    const facility = facilities.find(row => row.facilityId === id), seconds = Math.max(0, ...needs.filter(row => facility.rates[row.key] > 0).map(row => row.quantity / facility.rates[row.key]));
    const outputs = Object.fromEntries(Object.entries(facility.rates).map(([key, rate]) => [key, rate * seconds]));
    for (const [key, value] of Object.entries(outputs)) produced[key] = (produced[key] ?? 0) + value;
    const materials = needs.map(({key, quantity}) => ({key, quantity, expected: outputs[key] || 0, seconds: facility.rates[key] > 0 ? quantity / facility.rates[key] : null, remaining: facility.rates[key] > 0 ? 0 : quantity}));
    rows.push(...materials.map(row => ({...row, facilityId: id})));
    unresolved.push(...materials.filter(row => row.remaining > 1e-8).map(row => ({key: row.key, quantity: row.remaining, reason: facility.notes[0] ?? '产物未解锁／当前加成无法闭合'})));
    plans.push({...facility, seconds, materials, outputs});
  }
  return {facilities, plans, rows, unresolved, produced, seconds: Math.max(0, ...plans.map(row => row.seconds))};
}
