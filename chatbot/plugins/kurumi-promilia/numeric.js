// Independently expressed adapters for published numeric models. Units stay in native raw attributes.
import {fail, integer, number} from './policy.js';
export const f32 = Math.fround;
export const addAttributes = (target, source = {}) => {for (const [id, value] of Object.entries(source)) target[id] = (target[id] ?? 0) + Number(value); return target;};
export function roundEven(value, epsilon = 0) {
  if (!Number.isFinite(value)) fail('invalid_input');
  const floor = Math.floor(value), fraction = value - floor;
  return Math.abs(fraction - 0.5) <= epsilon ? floor + Math.abs(floor % 2) : floor + Number(fraction > 0.5);
}
export function equipmentStats(equipment, input = {}, profession = '') {
  const level = input.level ?? 0, quality = input.quality ?? 1;
  integer(level, 0, equipment.maxLevel);
  const grade = equipment.quality.find(row => row.grade === quality); if (!grade) fail('invalid_quality');
  const matched = equipment.professionMatch?.id === profession;
  return equipment.main.map(row => {
    const base = row.levels.findLast(item => item.level <= level)?.value ?? 0;
    const qualityValue = f32(f32(base) * f32(grade.multiplier));
    const matchBonus = matched ? f32(qualityValue * f32(equipment.professionMatch.bonus)) : 0;
    return {id: row.battleInfo, name: row.name, ratio: row.ratio, base, qualityValue, matchBonus, total: f32(qualityValue + matchBonus), matched};
  });
}
export function heroConfig(numeric, input = {}) {
  const value = {level: 1, rank: 1, runeSlots: [], favorability: 1, grade: 0, soul: {id: '', rank: 1, level: 1, grade: 0},
    equipment: Array.from({length: 5}, () => ({id: '', level: 0, star: 1, quality: 1})), ...input};
  value.soul = {id: '', rank: 1, level: 1, grade: 0, ...value.soul};
  value.equipment = value.equipment?.map(row => ({id: '', level: 0, star: 1, quality: 1, ...row}));
  integer(value.level, 1, numeric.maxLevel); integer(value.rank, 1, numeric.ranks.length); integer(value.favorability, 1, 10); integer(value.grade, 0, 6);
  if (!Array.isArray(value.runeSlots) || value.runeSlots.length > 20 || new Set(value.runeSlots).size !== value.runeSlots.length
    || !Array.isArray(value.equipment) || value.equipment.length !== 5) fail('invalid_input');
  for (const slot of value.runeSlots) {
    if (!numeric.ranks.find(row => row.rank === value.rank)?.runes.some(row => row.slot === slot)) fail('invalid_rune_slot');
  }
  return value;
}
export function heroStats(numeric, model, input = {}) {
  const config = heroConfig(numeric, input), hero = model.heroes[numeric.id]; if (!hero) fail('model_data_missing');
  const modules = [], skills = [], equipmentRows = [], setCounts = new Map(), entryLevels = new Map();
  const append = (name, attributes, white) => {if (Object.values(attributes ?? {}).some(value => value !== 0)) modules.push({name, attributes, white});};
  append('角色等级', hero.base[config.level - 1], true);
  const ascension = {};
  for (const rank of numeric.ranks.filter(row => row.rank <= config.rank)) {
    if (rank.rank < config.rank) addAttributes(ascension, rank.attributes);
    for (const rune of rank.runes) if (rank.rank < config.rank || config.runeSlots.includes(rune.slot)) addAttributes(ascension, rune.attributes);
  }
  append('临阶与星赐', ascension, true);
  append('好感度', hero.favorability.filter(row => row.level <= config.favorability).reduce((out, row) => addAttributes(out, row.attributes), {}), true);
  for (const grade of hero.grades.filter(row => row.grade <= config.grade)) {
    append(`定弦${grade.grade} · ${grade.name}`, grade.attributes, true);
    skills.push({...grade, id: `grade-${grade.grade}`, level: grade.grade, source: '定弦'});
  }
  const soul = model.souls.find(row => row.id === config.soul.id);
  if (config.soul.id && !soul) fail('unknown_soul');
  if (soul) {
    const rank = soul.ranks.find(row => row.rank === config.soul.rank); if (!rank) fail('invalid_rank');
    integer(config.soul.level, 1, rank.levelLimit); integer(config.soul.grade, 0, Math.max(...soul.grades.map(row => row.grade), 0));
    append(`灵子 · ${soul.name}`, Object.fromEntries(soul.attributes.map(row => [row.id, Math.floor((row.values[config.soul.level - 1] ?? 0) + (rank.bonus[row.id] ?? 0))])), true);
    const active = soul.profession === '0' || soul.profession === hero.profession, chosen = new Map();
    for (const grade of soul.grades.filter(row => row.grade <= config.soul.grade).sort((a, b) => a.grade - b.grade)) chosen.set(grade.slot, grade);
    for (const grade of chosen.values()) {
      const entry = model.entries[grade.id]?.find(row => row.level === grade.level);
      if (!entry) continue;
      skills.push({...entry, source: '灵子技能', active, profession: soul.profession});
      if (active) append(`灵子技能 · ${entry.name}`, entry.attributes, true);
    }
  }
  config.equipment.forEach((selected, index) => {
    if (!selected?.id) return;
    const equipment = model.equipment.find(row => row.id === selected.id && row.slot === index + 1); if (!equipment) fail('invalid_equipment_slot');
    integer(selected.star ?? 1, 1, equipment.maxStar);
    const main = equipmentStats(equipment, selected, hero.profession);
    equipmentRows.push({id: equipment.id, name: equipment.name, slot: equipment.slot, main});
    append(`装备 · ${equipment.name}`, main.reduce((out, row) => addAttributes(out, {[row.id]: row.total}), {}), false);
    const entries = new Map();
    for (const entry of equipment.entries.filter(row => row.star <= (selected.star ?? 1))) entries.set(entry.id, entry);
    for (const entry of entries.values()) entryLevels.set(entry.id, (entryLevels.get(entry.id) ?? 0) + entry.level);
    if (equipment.set) setCounts.set(equipment.set.id, {...equipment.set, count: (setCounts.get(equipment.set.id)?.count ?? 0) + 1});
  });
  for (const [id, level] of entryLevels) {
    const entries = model.entries[id]; if (!entries?.length) continue;
    const entry = entries.findLast(row => row.level <= level) ?? entries[0];
    skills.push({...entry, source: '普通装备技能', active: true, combinedLevel: level});
    append(`装备技能 · ${entry.name}`, entry.attributes, false);
  }
  const sets = [...setCounts.values()].map(set => ({...set, effects: set.effects.map(effect => ({...effect, active: set.count >= effect.pieces}))}));
  for (const set of sets) for (const effect of set.effects.filter(row => row.active)) {
    skills.push({...effect, source: `套装 · ${set.name}`, level: 1, active: true});
    append(`套装 · ${set.name} ${effect.pieces}件`, effect.attributes, false);
  }
  const raw = {}, white = {};
  for (const entry of modules) {addAttributes(raw, entry.attributes); if (entry.white) addAttributes(white, entry.attributes);}
  const evaluate = (attributes, row) => {
    if (row.groupType !== 1) return attributes[row.id] ?? 0;
    const children = model.attributes.filter(item => item.baseId === row.id), percent = children.find(item => item.groupType === 2), flat = children.find(item => item.groupType === 3);
    return f32(f32((attributes[row.id] ?? 0) * f32(1 + (attributes[percent?.id] ?? 0) / 10000)) + (attributes[flat?.id] ?? 0));
  };
  const hiddenOrder = {'29': 3.1, '107': 3.2};
  const rows = model.attributes.filter(row => row.section > 0 || Object.hasOwn(hiddenOrder, row.id))
    .map(row => Object.hasOwn(hiddenOrder, row.id) ? {...row, section: 2, order: hiddenOrder[row.id], gameHidden: row.section === 0} : row)
    .sort((a, b) => a.section - b.section || a.order - b.order).map(row => {
      const total = evaluate(raw, row), split = model.display.splitIds.includes(row.id), black = split ? evaluate(white, row) : total;
      return {...row, total, black, green: split ? f32(total - black) : 0,
        parts: modules.map(entry => ({name: entry.name, white: entry.white, value: evaluate(entry.attributes, row)})).filter(entry => entry.value)};
    });
  return {rows, skills, sets, modules, raw, level: config.level, rank: config.rank, grade: config.grade, heroId: numeric.id, equipmentStats: equipmentRows,
    config, warnings: config.level < numeric.ranks[config.rank - 1].levelLimit ? ['当前临阶的最低等级条件未满足；这是显式试算，不是合法账号状态。'] : []};
}
export function petConfig(numeric, input = {}) {
  const config = {mode: 'battle', level: 1, potentials: {}, factorIds: [], pulseCount: 0, favorabilityLevel: 1, inheritanceEnabled: false,
    holder: {attack: 0, defense: 0, hp: 0}, catalogBonuses: [], surveyBonuses: [], ...input};
  config.holder = {attack: 0, defense: 0, hp: 0, ...config.holder};
  if (!['battle', 'arena'].includes(config.mode) || !Array.isArray(config.factorIds) || config.factorIds.length > 8 || new Set(config.factorIds).size !== config.factorIds.length) fail('invalid_input');
  integer(config.level, 1, numeric.maxLevel); integer(config.pulseCount, 0, 100); integer(config.favorabilityLevel, 1, 10);
  for (const rank of Object.values(config.potentials)) integer(rank, 1, 9);
  for (const value of Object.values(config.holder)) number(value, 0, 1000000000);
  return config;
}
export function petStats(numeric, species, model, pulses, input = {}) {
  const config = petConfig(numeric, input), byId = new Map(model.attributes.map(row => [row.id, row]));
  integer(config.pulseCount, 0, pulses.length);
  if (Object.keys(config.potentials).some(id => !model.sixDimensions.some(row => row.id === id))) fail('invalid_potential');
  for (const rows of [config.catalogBonuses, config.surveyBonuses]) for (const row of rows) if (!byId.has(row.id)) fail('unknown_attribute');
  const base = {}, gains = {}, black = {}, parts = {}, blackParts = {}, greenParts = {};
  const bonus = (id, value, source) => {
    const row = byId.get(id), key = row?.groupBaseId || id;
    gains[key] = (gains[key] ?? 0) + value;
    (parts[key] ??= {})[source] = (parts[key]?.[source] ?? 0) + value;
    const isBlack = source !== '因子' && (!row?.groupType || row.groupType === 1), map = isBlack ? blackParts : greenParts;
    (map[key] ??= {})[source] = (map[key]?.[source] ?? 0) + value;
    if (isBlack) black[key] = (black[key] ?? 0) + value;
  };
  const arena = config.mode === 'arena', arenaPet = model.arena?.pets[species.petId];
  if (arena && (!arenaPet || !model.arena.rules[0] || model.arena.previewMode !== 'native-local-preview')) fail('model_data_missing');
  const arenaBase = id => ((arenaPet?.baseAttributes[id] ?? 0) * (model.arena?.levelAttributes[config.level - 1]?.[id] ?? 0)) / (model.arena?.scaledAttributes.includes(id) ? 10000 : 1);
  for (const row of numeric.attributes) {
    const precise = species.preciseBaseAttributes?.find(item => item.id === row.id);
    let value = arena ? arenaBase(row.id) : Number(precise?.values[config.level - 1] ?? row.values[config.level - 1] ?? row.values[0] ?? 0);
    const talent = row.talents?.find(item => item.level === (config.potentials[row.id] ?? 3));
    if (talent) value = row.id === '7' ? value + talent.interA : row.isRatio ? value : value * talent.interA / 100;
    base[row.id] = value;
  }
  for (const row of species.extraAttributes) base[row.id] = arena ? arenaBase(row.id) : Number(row.values[config.level - 1] ?? 0);
  const factors = config.factorIds.filter(Boolean).map(id => {const row = model.factors.find(item => item.id === id); if (!row) fail('unknown_factor'); return row;});
  const factorGains = factors.filter(row => row.static).reduce((out, row) => addAttributes(out, row.attributes), {});
  for (const [id, value] of Object.entries(factorGains)) {
    const row = byId.get(id), key = row?.groupBaseId || id;
    bonus(id, row?.groupType === 2 ? (base[key] ?? 0) * value / (row.isRatio ? 10000 : 1) : value, '因子');
  }
  const activePulses = pulses.slice(0, config.pulseCount);
  for (const pulse of activePulses) for (const row of pulse.bonuses) bonus(row.id, row.value * (row.isRatio ? 100 : 1), arena ? '组卡源脉' : '源脉');
  if (!arena) for (const [key, source] of [['catalogBonuses', '星临图志'], ['surveyBonuses', '属性图志调查']]) {
    for (const row of config[key]) bonus(row.id, row.value * (row.isRatio ? 100 : 1), source);
  }
  const favor = model.favorability.find(row => row.level === config.favorabilityLevel) ?? model.favorability[0], inherited = {attack: 0, defense: 0, hp: 0};
  if (!arena && config.inheritanceEnabled) for (const [name, id] of [['attack', '2001'], ['defense', '2003'], ['hp', '2005']]) {
    inherited[name] = Math.floor(config.holder[name] * favor.effect / 10000); bonus(id, inherited[name], '牵绊继承');
  }
  const attributes = [...new Set([...model.attributes.filter(row => row.visible).map(row => row.id), ...Object.keys(gains)])].flatMap(id => {
    const row = byId.get(id); if (!row || [2, 3].includes(row.groupType)) return [];
    return [{id, name: row.name, isRatio: row.isRatio, visible: row.visible, displaySection: row.displaySection ?? 0, displayOrder: row.displayOrder ?? 0,
      base: Math.round((base[id] ?? 0) + (black[id] ?? 0)), bonus: Math.round((gains[id] ?? 0) - (black[id] ?? 0)), total: Math.round((base[id] ?? 0) + (gains[id] ?? 0)),
      parts: parts[id] ?? {}, blackParts: blackParts[id] ?? {}, greenParts: greenParts[id] ?? {}}];
  });
  const weight = (rank, spec) => spec.weights[spec.levels.findIndex(value => rank <= value)] ?? spec.weights.at(-1) ?? 0;
  let qualification = 0;
  for (const row of model.sixDimensions) {
    const rank = config.potentials[row.id] ?? 3, delta = rank - model.qualification.average;
    qualification += species.recommended[0] === row.id ? delta * weight(rank, species.recommended.length === 1 ? model.qualification.only : model.qualification.main)
      : species.recommended[1] === row.id ? delta * weight(rank, model.qualification.second) : Math.max(delta, model.qualification.minimum);
  }
  return {attributes, qualification, crown: model.crownBands.find(row => qualification >= row.min && qualification <= row.max) ?? null,
    favor, inherited, effectiveLevel: config.level, effectivePulseCount: activePulses.length, skillLevels: arena ? 0 : activePulses.reduce((sum, row) => sum + row.skillLevels, 0),
    conditionalFactors: factors.filter(row => !row.static), factorScore: factors.reduce((sum, row) => sum + row.gradeScore, 0),
    config, notice: arena ? '竞技场本地预览，非服务器实测结论。' : '保留模板与潜能精度，展示拆分取整；牵绊继承向下取整。'};
}
export function enemyStats(data, {level = 1, presetId, players = 1} = {}) {
  integer(level, 1, data.maxLevel); integer(players, 1, 3);
  const row = data.levels.find(item => item.level === level); if (!row) fail('model_data_missing');
  const preset = presetId === undefined ? null : data.presets.find(item => item.id === presetId); if (presetId !== undefined && !preset) fail('unknown_preset');
  const factors = {};
  const adjusted = (key, id) => {
    const raw = preset?.attributes.find(item => item.id === id)?.raw ?? 10000;
    const multi = preset?.multiplayer.find(item => item.players === players)?.attributes.find(item => item.id === id)?.raw;
    const factor = multi === undefined ? raw : Math.trunc(f32(f32(multi) * f32(f32(raw) / 10000)));
    factors[key] = factor; return Math.floor(row[key] * factor / 10000);
  };
  return {level, players, presetId: presetId ?? null, attack: adjusted('attack', '1'), defense: adjusted('defense', '3'), hp: adjusted('hp', '5'),
    weaknessPoint: adjusted('weaknessPoint', '201'), correctionRaw: factors, critRate: data.critRate, critDamage: data.critDamage,
    notice: preset?.notice ?? '基础敌人面板，不含未选择的副本与联机修正。'};
}
export function breakPreview(rules, input = {}) {
  const {breakPercent = 0, breakValue = 0, tagBonusPercent = 0, targetWeaknessPercent = 100, targetElementWeaknessPercent = 100,
    suppressionEnabled = false, levelDeficit = 0, minClamp = -1, maxClamp = -1, currentRemainingStance = null} = input;
  number(breakPercent, 0, 1000000); number(breakValue, 0, 1000000000); number(tagBonusPercent, -100, 1000000);
  number(targetWeaknessPercent, 0, 1000000); number(targetElementWeaknessPercent, 0, 1000000); integer(levelDeficit, 0, 110);
  const deficit = suppressionEnabled ? levelDeficit : 0, suppression = deficit ? rules.fz.levelPressure[Math.min(deficit, rules.fz.levelPressure.length) - 1] : 1;
  const unpressedRaw = breakPercent / 100 * breakValue * Math.max(0, 1 + tagBonusPercent / 100) * targetWeaknessPercent / 100 * targetElementWeaknessPercent / 100;
  const unclampedRaw = unpressedRaw * suppression;
  let rawDeduction = maxClamp >= 0 ? Math.min(unclampedRaw, maxClamp) : unclampedRaw;
  if (minClamp >= 0) rawDeduction = Math.max(rawDeduction, minClamp);
  const estimatedDeduction = roundEven(rawDeduction, 1e-9);
  return {unpressedRaw, unclampedRaw, rawDeduction, estimatedDeduction, suppressionFactor: suppression,
    remainingStancePreview: currentRemainingStance === null ? null : Math.max(0, currentRemainingStance - estimatedDeduction), serverAuthorityNotice: rules.fz.serverAuthorityNotice};
}
export function counterPreview(rules, {heroId, tier = 'standard', maxStance = rules.S$.referenceMaxStance, absorptionMultiplier = 1} = {}) {
  const hero = rules.S$.heroes.find(row => String(row.heroId) === heroId); if (heroId && !hero) fail('unknown_counter');
  const selected = hero?.tier ?? tier, spec = rules.S$.tiers[selected]; if (!spec) fail('invalid_input');
  number(maxStance, 0, 1000000000); number(absorptionMultiplier, 0, 1000000);
  const ratioRaw = hero?.ratioRaw ?? spec.ratioRaw, baseDeductionRaw = maxStance > 0 ? Math.max(1, maxStance * ratioRaw / 10000) : 0;
  return {heroId: hero?.heroId ?? null, tier: selected, ratioRaw, maxStance, absorptionMultiplier, baseDeductionRaw,
    unclampedAdjustedRaw: baseDeductionRaw * absorptionMultiplier, estimatedDeduction: roundEven(baseDeductionRaw * absorptionMultiplier, 1e-9), normalLevelSuppressionApplied: false};
}
