// Explicit hypothetical progression and public-source budgets. No account inventory is read.
import {fail, integer, number} from './policy.js';
import {collection, collectionFacilities} from './production.js';
import {ranch} from './ranch.js';
export const materialKey = row => `${row.kind}:${row.id}`;
export function mergeCosts(lists) {
  const rows = new Map();
  for (const list of lists) for (const row of list ?? []) {
    const key = materialKey(row); rows.set(key, {...row, quantity: (rows.get(key)?.quantity ?? 0) + row.quantity});
  }
  return [...rows.values()].filter(row => row.quantity > 0);
}
export function progressionDefaults(row, module) {
  return {module, id: row.id, currentLevel: module === 'equipment' ? 0 : 1, level: module === 'equipment' ? row.levels.at(-1)?.level || 0 : row.levels?.length || 1,
    currentExp: 0, currentRank: 1, rank: row.ranks?.at(-1)?.rank || 1, currentRunes: [], runes: row.ranks?.at(-1)?.runes?.map(row => row.slot) || [],
    currentStar: 0, star: row.upgrades?.at(-1)?.star || 0, hasBase: true, pulse: 0, currentPulse: 0, evolve: false, count: 1, choices: {}, potentials: {}, currentPotentials: {}};
}
export function progressionCost(model, input) {
  const row = model.catalog[input.module]?.find(row => row.id === input.id); if (!row) fail('entity_not_in_catalog');
  const form = {...progressionDefaults(row, input.module), ...input}, lists = [], warnings = [];
  const maxLevel = input.module === 'equipment' ? row.levels.at(-1)?.level || 0 : row.levels?.length || 1;
  for (const field of ['currentLevel', 'level']) integer(form[field], input.module === 'equipment' ? 0 : 1, maxLevel);
  for (const field of ['currentRank', 'rank']) integer(form[field], 1, row.ranks?.length || 1);
  for (const field of ['currentStar', 'star']) integer(form[field], 0, Math.max(row.maxGrade || 0, row.upgrades?.at(-1)?.star || 0));
  number(form.currentExp, 0, 1e12); integer(form.count, 1, 100000);
  for (const field of ['currentRunes', 'runes']) {
    const rank = row.ranks?.find(row => row.rank === (field === 'runes' ? form.rank : form.currentRank));
    if (!Array.isArray(form[field]) || new Set(form[field]).size !== form[field].length || form[field].some(slot => !rank?.runes?.some(row => row.slot === slot))) fail('invalid_rune_slot');
  }
  if (Object.keys(form.potentials).concat(Object.keys(form.currentPotentials)).some(id => !row.potentials?.some(item => item.id === id))) fail('invalid_potential');
  for (const [id, choice] of Object.entries(form.choices)) if (!row.optionalGroups?.some(group => group.id === id && group.options.some(option => option.id === choice))) fail('invalid_material_choice');
  let experience = 0;
  if (['hero', 'soulessence', 'pet'].includes(form.module)) {
    experience = Math.max(0, row.levels.slice(Math.min(form.currentLevel, form.level) - 1, form.level - 1).reduce((a, b) => a + b, 0) - form.currentExp);
    if (experience && form.module !== 'pet') {
      lists.push([{kind: 'exp', id: 'shared', name: '角色／灵子升级经验', quantity: experience}], [{kind: '10', id: '2', name: '尤尼', quantity: Math.floor(experience * (form.module === 'hero' ? model.heroGoldPerExp : model.soulGoldPerExp))}]);
      if (form.module === 'soulessence' && model.soulGoldEvidence) warnings.push(model.soulGoldEvidence);
    }
  }
  if (form.module === 'hero') {
    for (const rank of row.ranks) {
      if (rank.rank < form.rank && rank.rank >= form.currentRank) lists.push(rank.costs);
      for (const rune of rank.runes) {
        const target = rank.rank < form.rank || rank.rank === form.rank && form.runes.includes(rune.slot);
        const owned = rank.rank < form.currentRank || rank.rank === form.currentRank && form.currentRunes.includes(rune.slot);
        if (target && !owned) lists.push(rune.costs, [{kind: '3', id: rune.itemId, name: rune.name, quantity: 1}]);
      }
    }
    const minimum = row.ranks.find(row => row.rank === form.rank)?.levelLimit || 1;
    if (form.level < minimum) warnings.push(`目标临阶要求角色至少Lv${minimum}，请提高目标等级。`);
  } else if (form.module === 'soulessence') {
    const autoRank = row.ranks.find(row => row.levelLimit >= form.level)?.rank ?? row.ranks.at(-1).rank;
    lists.push(...row.ranks.filter(row => row.rank >= form.currentRank && row.rank < Math.max(form.rank, autoRank)).map(row => row.costs));
    const stars = Math.max(0, form.star - form.currentStar);
    if (stars && row.starMaterial) {lists.push([{...row.starMaterial, quantity: stars}]); warnings.push('同调预算按每级消耗1件未同调的同名灵子，替代材料贡献未自动折算。');}
  } else if (form.module === 'equipment') {
    lists.push(...row.levels.filter(row => row.level >= form.currentLevel && row.level < form.level).map(row => row.costs));
    const upgrades = row.upgrades.filter(row => row.star > form.currentStar && row.star <= form.star); lists.push(...upgrades.map(row => row.costs));
    const copies = upgrades.reduce((sum, row) => sum + row.copies, 0) + Number(!form.hasBase);
    if (copies) lists.push([{kind: 'equipment', id: row.id, name: row.title, quantity: copies}]);
  } else if (form.module === 'pet') {
    integer(form.currentPulse, 0, row.pulse.length); integer(form.pulse, 0, row.pulse.length);
    lists.push(...row.pulse.slice(form.currentPulse, form.pulse).map(row => row.costs));
    if (form.evolve && row.evolutions[0]) lists.push(row.evolutions[0].costs);
    for (const potential of row.potentials) {
      const from = form.currentPotentials[potential.id] || 1, to = form.potentials[potential.id] || 1;
      integer(from, 1, potential.levels.at(-1)?.level || 1); integer(to, 1, potential.levels.at(-1)?.level || 1);
      const exp = potential.levels.filter(row => row.level >= from && row.level < to).reduce((sum, row) => sum + row.nextExpVal, 0);
      if (exp) lists.push([{kind: '3', id: potential.feedItem.id, name: potential.feedItem.name, quantity: Math.ceil(exp / potential.feedItem.experience)}]);
    }
  } else if (form.module === 'home') {
    const choices = row.optionalGroups.map(group => group.options.find(row => row.id === form.choices[group.id])?.cost).filter(Boolean);
    lists.push([...row.costs, ...choices].map(row => ({...row, quantity: row.quantity * form.count})));
    if (choices.length < row.optionalGroups.length) warnings.push('可选配方材料尚未选择，材料合计不完整。');
  }
  if (form.level < form.currentLevel || form.rank < form.currentRank || form.star < form.currentStar) warnings.push('目标低于当前进度，较低部分按零消耗处理，不计算退款。');
  return {costs: mergeCosts(lists), experience, pulseSkillGain: form.module === 'pet' ? row.pulse.slice(form.currentPulse, form.pulse).reduce((sum, row) => sum + (row.skillLevels || 0), 0) : 0, warnings};
}
const positive = value => Math.max(0, Number(value) || 0);
export function sourceBudget(model, costs, inventory = {}, choices = {}, config = {}) {
  const needed = new Map(costs.map(row => [materialKey(row), row.quantity])), owned = new Map(Object.entries(inventory).map(([key, value]) => [key, positive(value)]));
  const produced = new Map(), farms = new Map(), yieldsCache = new Map(), crafts = [], periods = [], notes = [], used = new Map(); let extraExp = 0;
  const record = (key, row) => {const list = used.get(key) ?? []; if (!list.some(item => item.id === row.id)) list.push(row); used.set(key, list);};
  const updateExp = () => {
    owned.set('exp:shared', positive(inventory['exp:shared']) + model.expItems.reduce((sum, row) => sum + Math.max(0, (owned.get(`3:${row.id}`) || 0) - (needed.get(`3:${row.id}`) || 0)) * row.experience, 0));
    produced.set('exp:shared', Math.max(0, extraExp + model.expItems.reduce((sum, row) => sum + Math.max(0, (produced.get(`3:${row.id}`) || 0) - Math.max(0, (needed.get(`3:${row.id}`) || 0) - (owned.get(`3:${row.id}`) || 0))) * row.experience, 0)));
  };
  updateExp();
  const missing = key => Math.max(0, (needed.get(key) || 0) - (owned.get(key) || 0) - (produced.get(key) || 0));
  const require = (key, quantity) => {needed.set(key, (needed.get(key) || 0) + quantity); updateExp();};
  const supply = (key, quantity) => {if (key === 'exp:shared') extraExp += quantity; else produced.set(key, (produced.get(key) || 0) + quantity); updateExp();};
  const farmYields = farm => {
    if (yieldsCache.has(farm.id)) return yieldsCache.get(farm.id);
    const yields = {...farm.yields};
    for (const [key, value] of Object.entries(config.yieldOverrides?.[farm.id] || {})) if (Number(value) >= 0) yields[key] = Number(value);
    delete yields['10:11']; yields['exp:shared'] = model.expItems.reduce((sum, row) => sum + (yields[`3:${row.id}`] || 0) * row.experience, 0);
    if (config.yieldOverrides?.[farm.id]?.['exp:shared'] !== undefined) yields['exp:shared'] = Number(config.yieldOverrides[farm.id]['exp:shared']);
    yieldsCache.set(farm.id, yields); return yields;
  };
  const allowed = model.farms.filter(row => row.difficulty <= (config.maxDifficulty || 6) && (row.requiredPlayerLevel || 1) <= (config.playerLevel || 100));
  const options = key => allowed.filter(row => farmYields(row)[key] > 0 && (!choices[key] || choices[key] === 'auto' || choices[key] === row.id));
  const ranchSelected = key => model.ranch?.pets.some(row => row.outputs.some(row => row.key === key)) && (choices[key] === 'ranch' || ((!choices[key] || choices[key] === 'auto') && !options(key).length && !model.recipes[key]));
  const collectionSelected = key => model.homeCollection && collectionFacilities(model.homeCollection, key).length > 0 && (choices[key] === 'home-collection' || ((!choices[key] || choices[key] === 'auto') && !options(key).length && !model.recipes[key] && !ranchSelected(key)));
  const craftOption = key => {
    const rows = (model.equipmentCrafts?.[key] || []).filter(row => row.difficulty <= (config.maxDifficulty || 6));
    return rows.find(row => choices[key] === `home:${row.id}`) ?? (choices[key] && choices[key] !== 'auto' ? undefined : rows.sort((a, b) => b.quantity - a.quantity || a.difficulty - b.difficulty)[0]);
  };
  const periodic = key => {
    const override = config.periodOverrides?.[key], source = (model.periodic[key] || []).find(row => choices[key] === `periodic:${row.id}`)
      ?? (choices[key] && choices[key] !== 'auto' ? undefined : (model.periodic[key] || []).find(row => ['recovery', 'production'].includes(row.kind)));
    if (!source && !override?.quantity) return false;
    const seconds = override?.hours > 0 ? 3600 * override.hours : source?.periodSeconds || 2592000 * Number(source?.refreshType === 3);
    const quantity = override?.quantity > 0 ? override.quantity : source?.quantity, gap = missing(key);
    if (!(gap > 0 && quantity > 0 && seconds > 0)) return false;
    const units = source && source.kind !== 'production' ? 1 : Math.max(1, Math.ceil(Number(override?.units) || 1));
    const availableNow = source?.kind === 'shop' ? Math.min(quantity, positive(override?.availableNow)) : 0;
    const previous = periods.find(row => row.key === key), amount = (previous?.amount || 0) + gap;
    if (source?.prices?.length) {
      const units = Math.ceil(amount / (source.unitQuantity || 1)) - Math.ceil((previous?.amount || 0) / (source.unitQuantity || 1));
      for (const price of source.prices) require(materialKey(price), price.quantity * units);
    }
    supply(key, gap);
    const cycles = Math.ceil(Math.max(0, amount - availableNow) / (quantity * units));
    const entry = {key, amount, sourceId: source?.id || 'manual', kind: source?.kind || 'manual', name: source?.name || '手动周期来源', quantity: quantity * units,
      availableNow, seconds, cycles, eta: cycles * seconds, condition: source?.condition, note: source?.note, prices: source?.prices || [], assumedMonth: source?.refreshType === 3 && !override?.hours};
    if (previous) Object.assign(previous, entry); else periods.push(entry);
    record(key, {id: `periodic:${entry.sourceId}`, name: entry.name}); return true;
  };
  const expKeys = new Set(model.expItems.map(row => `3:${row.id}`)), priority = key => key === '10:2' ? 2 : key === 'exp:shared' || expKeys.has(key) ? 1 : 0;
  for (let iteration = 0; iteration < 512; iteration++) {
    let changed = false;
    for (const key of [...needed.keys()]) {
      if (missing(key) <= 1e-8 || ranchSelected(key) || collectionSelected(key)) continue;
      const selectedCraft = craftOption(key);
      if (choices[key] === 'craft' || String(choices[key] || '').startsWith('home:') || (!options(key).length && (model.recipes[key] || selectedCraft) && (!choices[key] || choices[key] === 'auto'))) {
        const recipe = selectedCraft || model.recipes[key]; if (!recipe) continue;
        const useBlueprint = Boolean(selectedCraft && config.craftBlueprints?.[key]), yieldPerCraft = useBlueprint ? 1 : recipe.quantity || 1;
        const count = Math.ceil((missing(key) - 1e-8) / yieldPerCraft), yields = selectedCraft && !useBlueprint ? selectedCraft.yields : {[key]: yieldPerCraft};
        const name = selectedCraft ? selectedCraft.name + (useBlueprint ? '（使用织造图谱）' : '（随机制作）') : '按原生配方合成';
        for (const [key, quantity] of Object.entries(yields)) {supply(key, count * quantity); record(key, {id: `craft:${recipe.id}:${key}`, name, href: recipe.href});}
        const optional = (selectedCraft?.optionalGroups || []).flatMap(group => {
          const chosen = config.craftMaterialChoices?.[`${key}:${recipe.id}`]?.[group.id] ?? config.craftMaterialChoices?.[recipe.id]?.[group.id] ?? config.craftMaterialChoices?.[key]?.[group.id];
          const row = group.options.find(row => row.id === chosen) ?? group.options[0]; return row ? [row.cost] : [];
        });
        const costs = mergeCosts([[...recipe.costs, ...optional, ...(useBlueprint ? selectedCraft.blueprintCosts : [])]]);
        for (const row of costs) require(materialKey(row), row.quantity * count);
        crafts.push({key, count, quantity: count * yieldPerCraft, seconds: (recipe.timeSeconds || 0) * count, condition: recipe.condition, href: recipe.href, name, useBlueprint,
          random: Boolean(selectedCraft && !useBlueprint), yieldPerCraft, costs, satiety: (selectedCraft?.satiety || 0) * count, note: selectedCraft?.note}); changed = true;
      } else if (String(choices[key] || '').startsWith('periodic:') || !options(key).length && !model.recipes[key] || config.periodOverrides?.[key]?.quantity > 0) changed = periodic(key) || changed;
    }
    const gaps = [...needed.keys()].filter(key => missing(key) > 1e-8 && options(key).length).sort((a, b) => priority(a) - priority(b) || a.localeCompare(b));
    if (gaps.length) {
      const key = gaps[0], farm = options(key).sort((a, b) => farmYields(b)[key] / Math.max(1, b.stamina || 30) - farmYields(a)[key] / Math.max(1, a.stamina || 30) || a.id.localeCompare(b.id))[0];
      const yields = farmYields(farm), runs = Math.ceil((missing(key) - 1e-8) / yields[key]);
      farms.set(farm.id, {...farm, runs: (farms.get(farm.id)?.runs || 0) + runs, yields});
      const itemExp = model.expItems.reduce((sum, row) => sum + (yields[`3:${row.id}`] || 0) * row.experience, 0);
      for (const [key, quantity] of Object.entries(yields)) {if (key !== 'exp:shared') supply(key, quantity * runs); if (quantity > 0) record(key, {id: farm.id, name: farm.name, href: farm.href});}
      extraExp += ((yields['exp:shared'] || 0) - itemExp) * runs; updateExp();
      for (const row of farm.entryCosts || []) require(materialKey(row), row.quantity * runs);
      changed = true;
    }
    if (!changed) break;
    if (iteration === 511) notes.push('当前来源链超过安全展开上限，剩余缺口不视为已集齐。');
  }
  const farmRows = [...farms.values()], stamina = farmRows.reduce((sum, row) => sum + row.runs * row.stamina, 0);
  const ranchNeeds = Object.fromEntries([...needed.keys()].filter(key => ranchSelected(key) && missing(key) > 1e-8).map(key => [key, missing(key)]));
  const ranchPlan = model.ranch ? ranch(model.ranch, ranchNeeds, config.ranch || {}, config.playerLevel || 1) : undefined;
  for (const [key, value] of Object.entries(ranchPlan?.produced || {})) {supply(key, value); if (value > 0) record(key, {id: 'ranch', name: '牧场放牧计划', href: '#ranch-plan'});}
  const collectionNeeds = Object.fromEntries([...needed.keys()].filter(key => collectionSelected(key) && missing(key) > 1e-8).map(key => [key, missing(key)]));
  const homeCollection = model.homeCollection ? collection(model.homeCollection, collectionNeeds, config.homeCollection || {}, config.playerLevel || 1) : undefined;
  for (const [key, value] of Object.entries(homeCollection?.produced || {})) {
    supply(key, value); if (value > 0) record(key, {id: 'home-collection', name: '家园采集：' + homeCollection.plans.filter(row => row.outputs[key] > 0).map(row => row.facility.name).join('、'), href: '#home-collection-plan'});
  }
  const staminaSources = model.staminaSources.filter(row => config.staminaSources?.includes(row.id)), purchases = (model.staminaPurchases || []).slice(0, Math.floor(positive(config.dailyPurchases)));
  const naturalDaily = 86400 / model.staminaSeconds, averageDaily = naturalDaily + staminaSources.reduce((sum, row) => sum + row.amount / row.periodDays, 0) + purchases.reduce((sum, row) => sum + row.stamina, 0) + positive(config.extraDailyStamina);
  const recoverySeconds = Math.max(0, stamina - positive(config.currentStamina) - 60 * positive(config.staminaPotions)) / averageDaily * 86400;
  const staminaExchangeCosts = mergeCosts([...staminaSources.filter(row => row.prices.length).map(row => row.prices.map(price => ({...price, quantity: price.quantity * Math.ceil(recoverySeconds / (86400 * row.periodDays))}))), purchases.map(row => ({...row.price, quantity: row.price.quantity * Math.ceil(recoverySeconds / 86400)}))]);
  for (const row of staminaExchangeCosts) {const key = materialKey(row); require(key, row.quantity); if (missing(key) > 0) periodic(key);}
  const rows = [...needed].map(([key, quantity]) => ({key, quantity, owned: owned.get(key) || 0, missing: Math.max(0, quantity - (owned.get(key) || 0)), expected: produced.get(key) || 0, unresolved: missing(key)})).sort((a, b) => a.key.localeCompare(b.key));
  const periodicSeconds = Math.max(0, ...periods.map(row => row.eta)), craftSeconds = crafts.reduce((sum, row) => sum + row.seconds, 0);
  return {rows, recommendations: Object.fromEntries(rows.map(row => [row.key, row.missing <= 1e-8 ? [{id: 'owned', name: '已有库存足够，无需获取'}] : [...used.get(row.key) || [], ...(row.unresolved > 1e-8 ? [{id: 'unknown', name: '剩余来源未核实／当前选择不可用'}] : [])]])),
    farms: farmRows, crafts, periods, ranch: ranchPlan, homeCollection, stamina, naturalDaily, averageDaily, recoverySeconds, periodicSeconds, craftSeconds,
    estimatedSeconds: Math.max(recoverySeconds, periodicSeconds, ranchPlan?.seconds || 0, homeCollection?.seconds || 0) + craftSeconds,
    unresolved: rows.filter(row => row.unresolved > 1e-8), staminaExchangeCosts, notes};
}
