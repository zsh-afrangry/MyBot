// Reference, shield-before damage only. Keep every float32 boundary and per-hit round-to-even.
import {fail, integer, number} from './policy.js';
import {f32, roundEven} from './numeric.js';
export const ELEMENTS = ['火', '风', '地', '木', '冰', '水', '雷', '光', '暗'];
const elementAttribute = Object.fromEntries(['无', ...ELEMENTS].map((name, i) => [name, String(51 + i)]));
const categoryAttribute = {普攻: '125', 重击: '127', 星鸣技: '129', 跃击: '131', 星决技: '133', 其他: ''};
const plus = (a, b) => f32(f32(a) + f32(b)), times = (a, b) => f32(f32(a) * f32(b)), divide = (a, b) => f32(f32(a) / f32(b));
const count = buff => Math.min(buff.stacks, buff.maxStacks ?? buff.stacks), strength = buff => buff.value * count(buff);
const identity = buff => `${buff.group || buff.id}:${buff.kind}:${buff.basis}:${buff.element || 'all'}:${buff.scope || 'team'}:${buff.scope === 'self' && buff.owner || ''}`;
const selected = (ids, buff) => [buff.id, ...buff.aliases || []].some(id => ids.includes(id));
export function dedupeBuffs(buffs) {
  const groups = new Map();
  for (const buff of buffs) {
    const key = identity(buff), old = groups.get(key), best = old && strength(old) > strength(buff) ? old : buff, id = `effect:${key}`;
    groups.set(key, {...best, id, sources: [...new Set([...old?.sources || [], ...buff.sources || [buff.source]])],
      origins: [...new Set([...old?.origins || [], ...buff.origins || [buff.name]])],
      aliases: [...new Set([...old?.aliases || [], ...old ? [old.id] : [], buff.id, ...buff.aliases || []])].filter(key => key !== id)});
  }
  return [...groups.values()];
}
export function breakProfile(rules, target = {}) {
  const id = target.enemyId?.trim(), row = id ? rules.To.find(row => row.id === id) : null;
  let mode = 'reference-template', verified = true, canAssumeBroken = true, canBreak = true, bonus = 5000, fallback = null, warning = null;
  if (id && !row) {mode = 'unknown-target'; verified = canAssumeBroken = canBreak = false; bonus = null; warning = '未知敌人，阻断目标破韧承伤与限定增益。';}
  else if (row?.lookup === 'unit_property' && typeof row.b221 === 'number') {mode = 'unit_property'; bonus = row.b221;}
  else if (row?.lookup === 'template-fallback') {
    verified = false; fallback = typeof row.fb221 === 'number' ? row.fb221 : null;
    canBreak = target.allowTemplateFallback === true && fallback !== null; bonus = canBreak ? fallback : null;
    mode = canBreak ? 'template-fallback' : 'template-fallback-unapplied'; warning = '缺严格联接，运行时回退待核；限定增益只作明确假设。';
  } else if (row?.lookup === 'no-stance') {mode = 'no-stance'; canAssumeBroken = canBreak = false; bonus = null; warning = '原表无架势条，破韧承伤及所有限定增益不生效。';}
  else if (row) {mode = 'unverified'; verified = canBreak = false; bonus = null; warning = '缺已联接模板，目标破韧承伤按×1；限定增益只作明确假设。';}
  return {mode, verified, canAssumeBroken, canBreak, breakBonus221: bonus, fallbackBreakBonus221: fallback, baseMultiplier: bonus === null ? 1 : 1 + bonus / 10000, warning};
}
export function damageHit(action, panel, buffs, sources, target, rules) {
  const profile = breakProfile(rules, target), broken = action.broken && profile.canAssumeBroken;
  const gradeIncluded = action.castSourceVersion === '3217420' && action.multiplierGrade !== undefined && action.category === '星决技';
  const choices = buffs.filter(buff => !(gradeIncluded && /^support:19900[12]:grade:1:星决增伤:all$/u.test(buff.id))
    && (buff.alwaysOn || selected(action.buffs || [], buff)) && (buff.sources || [buff.source]).some(source => sources.includes(source))
    && (buff.scope !== 'self' || Boolean(buff.owner) && buff.owner === panel.heroId) && (!buff.element || buff.element === action.element)
    && (!buff.categories?.length || buff.categories.includes(action.category)) && (!buff.requiresBroken || broken))
    .map(buff => action.buffStacks?.[buff.id] === undefined ? buff : {...buff, stacks: action.buffStacks[buff.id]});
  const groups = new Map();
  for (const buff of choices) {const key = identity(buff); if (!groups.has(key) || strength(buff) > strength(groups.get(key))) groups.set(key, buff);}
  const active = [...groups.values()], sum = kind => active.filter(buff => buff.kind === kind && (!['statPercent', 'statFlat'].includes(kind) || buff.basis === action.basis)).reduce((sum, buff) => sum + strength(buff), 0);
  const raw = {...panel.raw};
  for (const buff of active) if (buff.kind === 'native') for (const [id, value] of Object.entries(buff.nativeAttributes || {})) raw[id] = (raw[id] || 0) + value * count(buff);
  const basis = {ATK: '1', DEF: '3', MAXHP: '5'}[action.basis];
  const stat = Math.max(0, (raw[basis] || 0) * (1 + (raw[`100${basis}`] || 0) / 10000) + (raw[`200${basis}`] || 0)) * (1 + sum('statPercent') / 100) + sum('statFlat');
  const hits = Math.max(0, action.hits), initial = f32(f32(stat) * divide(100 * Math.max(0, action.ratio), 10000)) * hits;
  const critRate = Math.min(1, Math.max(0, ((raw['7'] || 0) / 100 + sum('critRate')) / 100));
  const critDamage = Math.max(1, ((raw['8'] || 15000) / 100 + sum('critDamage')) / 100);
  const penetration = Math.min(1, Math.max(0, (raw['29'] || 0) / 10000 + sum('penetration') / 100));
  const defense = Math.max(0, target.defense * Math.max(0, 1 - sum('defenseReduction') / 100) - (raw['107'] || 0) - sum('flatPenetration')) * (1 - penetration);
  const defenseScale = 500 + 5 * panel.level, factors = {基础伤害: initial};
  if (action.type !== 'true') {
    factors['防御'] = divide(defenseScale, plus(defenseScale, defense));
    const elementBonus = plus(divide(raw[elementAttribute[action.element]] || 0, 10000), divide(sum('element'), 100));
    const elementResist = plus(divide(100 * target.elementResistance, 10000), -divide(sum('elementVulnerability'), 100));
    factors['属性增伤'] = Math.max(0, plus(1, times(plus(elementBonus, -elementResist), divide(action.elementCalFactor ?? 10000, 10000))));
    const bonus = plus(divide((raw['21'] || 0) + (raw[categoryAttribute[action.category]] || 0), 10000), divide(sum('damage') + (action.type === 'overload' ? sum('overloadDamage') : 0), 100));
    const resist = plus(divide(100 * target.resistance, 10000), -divide(sum('vulnerability'), 100));
    factors['通用增伤'] = Math.max(0, plus(1, plus(bonus, -resist)));
    factors['属性克制'] = Math.max(0, 1 + 0.25 * action.advantage);
    factors['等级压制'] = target.suppression ? Math.pow(0.96, Math.max(0, target.level - panel.level)) : 1;
  }
  const overload = plus(times(raw['229'] || 0, 1 + (raw['1229'] || 0) / 10000), raw['2229'] || 0) * (1 + sum('overloadPercent') / 100) + sum('overload');
  const targetBroken = action.broken && profile.canBreak && profile.breakBonus221 !== null;
  const breakFactor = targetBroken ? plus(1, divide(profile.breakBonus221, 10000)) : 1;
  factors['破架势易伤'] = targetBroken ? Math.max(0, plus(breakFactor, divide(sum('breakVulnerability'), 100))) : 1;
  const pursuit = Math.min(6, Math.max(0, Math.floor(Number(action.pursuitStacks ?? target.pursuitStacks ?? 0) || 0)));
  if (action.type === 'overload') factors['超限强度'] = Math.max(1, plus(1, divide(overload, Number(rules.YH.MV))));
  else {
    factors['常规强度'] = plus(1, divide(overload, Number(rules.YH.pO)));
    factors['趁胜追击'] = targetBroken && pursuit > 0 ? plus(1, divide(pursuit * 1000, 10000)) : 1;
    factors['部位'] = Math.max(0, action.part) / 100;
  }
  if (action.type === 'normal') factors['特殊乘区'] = active.filter(buff => buff.kind === 'independent').reduce((value, buff) => value * Math.max(0, 1 + strength(buff) / 100), 1);
  const rate = action.type !== 'true' && action.canCrit ? action.type === 'overload' ? Math.min(1, Math.max(0, (raw['231'] || 0) / 10000 + sum('overloadCrit') / 100)) : critRate : 0;
  const crit = action.type !== 'true' && action.canCrit ? action.type === 'overload' ? 2 : critDamage : 1;
  const perHit = critMultiplier => {
    if (!hits) return 0;
    let damage = f32(Math.max(1, f32(initial / hits)));
    const apply = key => {damage = f32(damage * f32(typeof key === 'string' ? factors[key] : key));};
    if (action.type === 'true') {for (const key of ['常规强度', '部位', '破架势易伤', '趁胜追击']) apply(key); return Math.max(0, damage);}
    for (const key of ['防御', '属性增伤', '通用增伤']) apply(key);
    if (action.type === 'normal') {apply('常规强度'); apply('部位');} else apply('超限强度');
    apply(critMultiplier); apply('等级压制'); apply('属性克制'); damage = Math.max(1, damage);
    if (action.type === 'normal') {apply('特殊乘区'); apply('破架势易伤'); apply('趁胜追击');} else apply('破架势易伤');
    return damage;
  };
  const normalRaw = perHit(1), critRaw = perHit(crit), normal = roundEven(normalRaw) * hits, critical = roundEven(critRaw) * hits;
  return {normal, critical, expected: normal * (1 - rate) + critical * rate,
    unrounded: {normal: normalRaw * hits, critical: critRaw * hits, expected: normalRaw * hits * (1 - rate) + critRaw * hits * rate},
    stat, rate, crit, active: active.length, factors, breakProfile: profile};
}
const markCounts = (values = {}) => Object.fromEntries(ELEMENTS.map(element => [element, Math.min(5, Math.max(0, Math.floor(Number(values[element]) || 0)))]));
function heldBuffs(marks) {
  return [['火', 'statPercent', .5], ['雷', 'critRate', .2], ['雷', 'critDamage', .4], ['冰', 'penetration', .3], ['暗', 'element', .4], ['木', 'overloadCrit', .2], ['水', 'damage', .4]]
    .filter(([element]) => marks[element] > 0).map(([element, kind, value]) => ({id: `held:${element}:${kind}`, name: `${element}印记`, source: 'marks', scope: 'team', series: `mark:${element}`, group: `held:${element}:${kind}`, kind, value, basis: 'ATK', stacks: marks[element], maxStacks: 5}));
}
function markTimeline(actions, initial, grade, profile) {
  let marks = markCounts(initial), time = 0, onField, previous, ongoing = [];
  return actions.map(action => {
    time += Math.max(0, action.delaySeconds || 0); ongoing = ongoing.filter(row => row.expires > time);
    const warnings = []; let blocked = false;
    if (action.gradeRange && (grade < action.gradeRange[0] || grade > action.gradeRange[1])) {blocked = true; warnings.push('定弦跨越原生轨道分支，请重新添加技能；本次不结算或消耗印记。');}
    if (action.multiplierGrade !== undefined && action.multiplierGrade !== grade && !blocked) warnings.push('沿用添加时的定弦倍率，当前定弦需重新添加技能。');
    if (['10300213', '10700112', '10800113', '10800501', '10900101'].includes(action.castSkillId || '') && action.components?.some(row => !row.sourceKey && (row.element === '无' || row.name.includes('均分估算')))) {blocked = true; warnings.push('旧技能段缺原生伤害叶属性关联，阻断结算。');}
    if (action.broken && profile.warning) warnings.push(profile.warning);
    if (action.trigger) {
      const entering = action.trigger === 'enter';
      if (onField === entering) {blocked = true; warnings.push('重复入场或离场不触发星携技。');} else onField = entering;
    } else if (onField === false) {blocked = true; warnings.push('角色已离场，请先添加入场事件。');} else onField = true;
    if (action.requiresXiaoyuFinisher) {
      const chain = previous?.normalChain?.count === previous?.normalChain?.total && previous?.normalChain && Boolean(previous.normalChain.bonded) === Boolean(action.xiaoyuBonded);
      const skill = previous && ['10101012', '10101013'].includes(previous.castSkillId || '') && Boolean(previous.xiaoyuBonded) === Boolean(action.xiaoyuBonded);
      if (!chain && !skill) {blocked = true; warnings.push('派生重击前置动作不满足。');}
    }
    previous = blocked ? undefined : action;
    const before = markCounts(!blocked && action.marksBefore || marks), after = {...before}, consumed = {}, alternatives = new Set();
    if (!blocked && action.type !== 'overload') for (const option of action.consumeOptions || []) {
      const amount = Math.min(option.max, before[option.element] || 0);
      if (!amount || option.choice && alternatives.has(option.choice)) continue;
      consumed[option.element] = amount; after[option.element] -= amount; if (option.choice) alternatives.add(option.choice);
    }
    const postConsumption = {...after};
    for (const element of ELEMENTS) after[element] = Math.min(5, (after[element] || 0) + (blocked ? 0 : action.markGains?.[element] || 0));
    const markBuffs = [...heldBuffs(before), ...ongoing.map(row => row.buff)].map((buff, i) => ({...buff, id: `${action.id}:${buff.id}:${i}`}));
    const extraMarkBuffs = [...heldBuffs(postConsumption), ...ongoing.map(row => row.buff)].map((buff, i) => ({...buff, id: `${action.id}:extra:${buff.id}:${i}`}));
    for (const [element, kind, value] of [['雷', 'penetration', .3], ['暗', 'elementVulnerability', .4], ['木', 'overloadPercent', .6], ['水', 'defenseReduction', .5]]) if (consumed[element] > 0) {
      const base = `burst:${element}:${kind}`, buff = {id: base, name: `${element}超限后续增益`, source: 'marks', scope: ['水', '暗'].includes(element) ? 'enemy' : 'team', series: `mark:${element}`, group: base, kind, value, basis: 'ATK', stacks: consumed[element], maxStacks: 5};
      if (['木', '雷'].includes(element)) ongoing = ongoing.filter(row => row.buff.group !== base);
      else {const similar = ongoing.filter(row => row.buff.group.startsWith(base + ':')); if (similar.length >= 5) ongoing = ongoing.filter(row => row !== similar[0]); buff.group += `:${action.id}`;}
      ongoing.push({buff, expires: time + 15});
    }
    marks = markCounts(after);
    const extra = Object.entries(consumed).flatMap(([element, amount]) => {
      const option = action.consumeOptions.find(row => row.element === element), perMark = option.perMarkHit ?? (['10101013', '10300213', '11200113'].includes(action.castSkillId || '') || action.castSkillId === '11200101' && amount > 1);
      const row = {...action, id: `${action.id}:mark:${element}`, name: `${element}印记超限`, basis: 'ATK', type: 'overload', ratio: perMark ? 40 : 40 * amount, hits: perMark ? amount : 1, category: '其他', element, canCrit: true, consumeMarks: false};
      return element === '光' ? [row, {...row, id: row.id + ':true', type: 'true', ratio: perMark ? 30 : 30 * amount, canCrit: false}] : [row];
    });
    return {action, before, after: marks, consumed, warnings, extra, markBuffs, extraMarkBuffs, time, blocked, onField};
  });
}
export function damageSequence(actions, panel, buffs, sources, target, rules, enabledSeries, initialMarks = {}, impacts = true) {
  const timeline = markTimeline(actions, initialMarks, panel.grade ?? 0, breakProfile(rules, target));
  const allBuffs = [...buffs, ...timeline.flatMap(row => [...row.markBuffs, ...row.extraMarkBuffs])].map(row => ({...row, alwaysOn: false})), allSources = [...sources, 'marks'];
  const baseParts = timeline.map(row => row.blocked ? [] : row.action.components ? row.action.components.map((part, i) => ({...row.action, ...part, id: `${row.action.id}:part:${i}`})) : [row.action]);
  const expand = enabled => {
    const selection = new Set(enabled), chosen = buffs.filter(row => selection.has(row.series || row.group || row.id));
    const staticIds = chosen.filter(row => !row.activation).map(row => row.id), timed = chosen.filter(row => row.activation && row.owner === panel.heroId), timers = new Map();
    const trigger = (event, time) => {
      for (const buff of timed) if (buff.activation.event === event && buff.stacks > 0) {
        const old = timers.get(buff.id), stacks = event === 'consumeMark' && old && old.expires > time ? old.stacks + 1 : 1;
        timers.set(buff.id, {expires: time + buff.activation.seconds, stacks: Math.min(stacks, buff.stacks)});
      }
    };
    return timeline.map((row, i) => {
      if (!row.blocked && row.action.trigger === 'enter') trigger('enter', row.time);
      return [...baseParts[i], ...row.extra].flatMap((part, j) => {
        const isGenerated = j >= baseParts[i].length;
        if (j === baseParts[i].length && Object.values(row.consumed).some(value => value > 0)) trigger('consumeMark', row.time);
        const markBuffs = isGenerated ? row.extraMarkBuffs : row.markBuffs, buffStacks = {};
        for (const buff of timed) {const timer = timers.get(buff.id); if (timer && timer.expires > row.time) buffStacks[buff.id] = timer.stacks;}
        const ids = [...staticIds, ...Object.keys(buffStacks), ...markBuffs.map(row => row.id)], subgroup = {...part, buffs: ids, buffStacks, isGenerated};
        if (part.type !== 'overload' || part.hits <= 0) return [subgroup];
        trigger('afterOverload', row.time);
        const newBuffs = timed.filter(buff => buff.activation.event === 'afterOverload' && (timers.get(buff.id)?.expires ?? 0) > row.time && buffStacks[buff.id] === undefined);
        return part.hits <= 1 || !newBuffs.length ? [subgroup] : [{...subgroup, hits: 1}, {...subgroup, id: part.id + ':after-first', hits: part.hits - 1, buffs: [...ids, ...newBuffs.map(row => row.id)]}];
      });
    });
  };
  const parts = expand(enabledSeries), expanded = parts.flat(), evaluate = (part, chosen = allBuffs) => damageHit(part, panel, chosen, allSources, target, rules);
  const rows = timeline.map((row, i) => {
    const subgroups = parts[i], results = subgroups.map(part => evaluate(part));
    return {...row, subgroups, parts: results, baseCount: subgroups.filter(row => !row.isGenerated).length,
      normal: results.reduce((sum, row) => sum + row.normal, 0), critical: results.reduce((sum, row) => sum + row.critical, 0), expected: results.reduce((sum, row) => sum + row.expected, 0), active: results[0]?.active || 0, factors: results[0]?.factors || {}};
  });
  const totals = {normal: 0, critical: 0, expected: 0}; for (const row of rows) for (const key of Object.keys(totals)) totals[key] += row[key];
  const series = new Map();
  for (const buff of allBuffs) {const key = buff.series || buff.group || buff.id, group = series.get(key) ?? []; group.push(buff); series.set(key, group);}
  const seriesImpacts = impacts ? [...series].map(([id, group]) => {
    const selectedSeries = group.some(buff => buff.alwaysOn || expanded.some(row => selected(row.buffs, buff))), hasTimed = group.some(row => row.activation);
    const without = expanded.reduce((sum, row) => sum + evaluate(row, allBuffs.filter(buff => !group.includes(buff))).expected, 0);
    const withParts = !selectedSeries && hasTimed ? expand([...enabledSeries, id]).flat() : expanded;
    const withBuff = withParts.reduce((sum, row) => sum + evaluate(selectedSeries || hasTimed ? row : {...row, buffs: [...row.buffs, ...group.map(row => row.id)]}).expected, 0);
    return {id, name: group[0].seriesName || group[0].name, buffIds: group.map(row => row.id), selected: selectedSeries, without, withBuff, increase: withBuff - without, percent: without > 0 ? (withBuff - without) / without * 100 : null};
  }) : [];
  return {rows, totals, expanded, seriesImpacts};
}
export function validateDamageAction(action) {
  if (!['ATK', 'DEF', 'MAXHP'].includes(action.basis) || !['normal', 'overload', 'true'].includes(action.type) || !Object.hasOwn(elementAttribute, action.element) || !Object.hasOwn(categoryAttribute, action.category)) fail('invalid_input');
  number(action.ratio, 0, 1e7); integer(action.hits, 0, 10000); number(action.part, 0, 10000); integer(action.advantage, -1, 1);
  if (typeof action.canCrit !== 'boolean' || typeof action.broken !== 'boolean') fail('invalid_input');
}
