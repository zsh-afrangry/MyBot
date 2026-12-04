import {archiveMetadata, sectionObserved} from './account.js';
import {fail, identifier, object} from './policy.js';

const rows = value => Array.isArray(value) ? value.filter(object) : [];
const idOf = value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : undefined;
const whole = (value, min = 0, max = 100) => Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
const property = (value, key) => object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const at = (prefix, key) => prefix + '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1');

export const ACCOUNT_OPERATIONS = ['hero_stats', 'skills', 'battle', 'pet_stats', 'progression', 'ranch', 'collection', 'production'];

export function accountGrounding(doc) {
  const snapshot = {...archiveMetadata(doc), appliedFields: [], unobservedFields: [], overriddenByInput: []};
  const promilia = doc.promilia ?? {};
  const observedRows = (section, value = promilia[section]) => sectionObserved(doc, section) ? rows(value) : [];
  const byInstance = values => new Map(values.flatMap(row => {
    const id = idOf(row.guid ?? row.instance_id);
    return id === undefined ? [] : [[id, row]];
  }));
  const characters = observedRows('characters', doc.characters);
  const loadouts = observedRows('loadouts', promilia.loadouts?.characters);
  const itemsByGuid = byInstance(observedRows('items', doc.items)), ornamentsByGuid = byInstance(observedRows('ornaments'));
  const account = sectionObserved(doc, 'account') ? doc.account : {};

  function merge(input, key, observed, prefix) {
    const field = at(prefix, key);
    if (observed === undefined) snapshot.unobservedFields.push(field);
    if (Object.hasOwn(input, key)) {
      if (observed !== undefined) snapshot.overriddenByInput.push(field);
    } else if (observed !== undefined) {
      input[key] = observed;
      snapshot.appliedFields.push(field);
    }
  }

  function mergeConfig(input, values, prefix, key = 'config') {
    const current = input[key];
    if (current !== undefined && !object(current)) return;
    const config = {...current};
    for (const [field, observed] of Object.entries(values)) merge(config, field, observed, at(prefix, key));
    if (Object.keys(config).length) input[key] = config;
  }

  const character = id => characters.find(row => idOf(row.id) === id);

  async function groundHero(input, prefix, {take, resource, skills, allowEquipment}) {
    if (!object(input)) return input;
    identifier(input.heroId);
    const result = {...input}, observed = character(input.heroId);
    const loadout = loadouts.find(row => idOf(row.characterId) === input.heroId);
    const values = {level: whole(observed?.level, 1), rank: whole(observed?.rank, 1, 20), grade: whole(observed?.star, 0, 6)};
    const soulItem = itemsByGuid.get(idOf(loadout?.soulEssenceId ?? loadout?.soulessenceGuid ?? observed?.soulessence_guid));
    const soulId = idOf(soulItem?.item_id);
    const slots = loadout?.ornamentIds ?? loadout?.ornamentGuids;
    const ornamentGuids = Array.isArray(slots) ? slots : [];
    const ornaments = allowEquipment ? ornamentGuids.slice(0, 5).map(guid => ornamentsByGuid.get(idOf(guid))) : [];
    const model = soulId || ornaments.some(Boolean) ? await resource('hero-loadout') : null;
    const soul = (model?.souls ?? model?.soulessences)?.find(row => row.id === soulId);
    const equipment = Array.from({length: 5}, (_, index) => {
      const ornament = ornaments[index], id = idOf(ornament?.id);
      if (!id || !model?.equipment?.some(row => row.id === id && (row.slot === undefined || row.slot === index + 1))) return {id: ''};
      return {id, ...observedNumbers({
        level: whole(ornament.level ?? ornament.lv), star: whole(ornament.star, 1, 20), quality: whole(ornament.quality, 1, 20),
      })};
    });
    values.soul = soul && {id: soulId, ...observedNumbers({
      level: whole(soulItem.level ?? soulItem.lv, 1), rank: whole(soulItem.rank, 1, 20), grade: whole(soulItem.star ?? soulItem.grade, 0, 6),
    })};
    if (allowEquipment) values.equipment = equipment.some(row => row.id) ? equipment : undefined;
    mergeConfig(result, values, prefix);

    if (skills) {
      const detail = await take({module: 'hero', id: input.heroId});
      if (!Array.isArray(detail.skills)) fail('model_data_missing');
      const levels = Array.isArray(observed?.system_skill_levels) ? observed.system_skill_levels : [];
      mergeConfig(result, Object.fromEntries(detail.skills.map((skill, index) => [skill.id, whole(levels[index], 1)])), prefix, 'skillLevels');
    }
    return result;
  }

  function groundPet(input, prefix) {
    if (input.petGuid !== undefined) identifier(input.petGuid);
    const guid = row => idOf(row.guid ?? row.instance_id);
    const matching = observedRows('petIndividuals').filter(row => idOf(row.config_id ?? row.pet_id ?? row.id) === input.petId
      && (input.petGuid === undefined || guid(row) === input.petGuid));
    if (matching.length > 1) fail('account_pet_ambiguous', {candidates: matching.slice(0, 8).map(row => ({
      guid: guid(row) ?? null, level: whole(row.lv ?? row.level, 1) ?? null,
    }))});
    if (input.petGuid !== undefined && !matching.length) fail('account_pet_not_found');
    const result = {...input};
    mergeConfig(result, {level: whole(matching[0]?.lv ?? matching[0]?.level, 1)}, prefix);
    return result;
  }

  function groundProgression(input, prefix, inventorySchema) {
    const result = {...input};
    const observed = new Map();
    for (const [section, kind, idKey, countKey] of [['inventory', 3, 'itemid', 'itemnum'], ['currencies', 1, 'attr_id', 'attr_val']]) {
      for (const row of observedRows(section)) {
        const id = idOf(row[idKey]);
        if (!id || id.length > 198 || !/^[A-Za-z0-9_-]+$/u.test(id)) continue;
        const value = row[countKey];
        observed.set(kind + ':' + id, Number.isFinite(value) && value >= 0 && value <= inventorySchema.values.max ? value : undefined);
      }
    }
    if (input.inventory === undefined || object(input.inventory)) {
      const inventory = {...input.inventory};
      for (const [key, value] of observed) merge(inventory, key, value, at(prefix, 'inventory'));
      if (Object.keys(inventory).length) result.inventory = inventory;
    }
    if (Array.isArray(input.targets)) result.targets = input.targets.map((target, index) => {
      if (!object(target) || target.module !== 'hero') return target;
      const entry = {...target}, found = character(target.id), targetPath = at(at(prefix, 'targets'), index);
      const exp = found?.exp ?? found?.experience;
      merge(entry, 'currentLevel', whole(found?.level, 1), targetPath);
      merge(entry, 'currentExp', Number.isFinite(exp) && exp >= 0 && exp <= 1e12 ? exp : undefined, targetPath);
      merge(entry, 'currentRank', whole(found?.rank, 1, 20), targetPath);
      merge(entry, 'currentStar', whole(found?.star, 0, 20), targetPath);
      return entry;
    });
    mergeConfig(result, {playerLevel: whole(account.level, 1)}, prefix);
    return result;
  }

  return {snapshot, async apply(operation, input, prefix, {take, resource, contract}) {
    if (!object(input)) return input;
    if (operation === 'hero_stats' || operation === 'skills') {
      return groundHero(input, prefix, {take, resource, skills: operation === 'skills', allowEquipment: true});
    }
    if (operation === 'battle' && Array.isArray(input.members) && input.members.length <= 4) {
      const members = [];
      for (const [index, member] of input.members.entries()) members.push(await groundHero(member, at(at(prefix, 'members'), index),
        {take, resource, skills: true, allowEquipment: index === 0}));
      return {...input, members};
    }
    if (operation === 'pet_stats') return groundPet(input, prefix);
    if (operation === 'progression') return groundProgression(input, prefix, contract.properties.inventory);
    const result = {...input};
    if (['ranch', 'collection', 'production'].includes(operation)) merge(result, 'playerLevel', whole(account.level, 1), prefix);
    if (operation === 'ranch') {
      const homeLevel = whole(account.home_level, 1), model = await resource('progression-planner');
      mergeConfig(result, {homeLevel: model.ranch.homeLevels.some(row => row.level === homeLevel) ? homeLevel : undefined}, prefix);
    }
    return result;
  }, noteUnknownInventory(prefix, budget, inventory, model) {
    const unknown = new Set(snapshot.unobservedFields);
    const note = key => {
      const field = at(at(prefix, 'inventory'), key);
      if (!unknown.has(field)) {unknown.add(field); snapshot.unobservedFields.push(field);}
    };
    let hasUnknown = false;
    for (const row of budget.rows) {
      if (row.key === 'exp:shared') {
        for (const item of model.expItems) if (property(inventory, '3:' + item.id) === undefined) note('3:' + item.id);
      }
      if (property(inventory, row.key) === undefined && (row.key !== 'exp:shared'
        || model.expItems.some(item => property(inventory, '3:' + item.id) === undefined))) {
        note(row.key);
        row.owned = null;
        hasUnknown = true;
      }
    }
    if (hasUnknown) budget.notes.push('库存为 null 的材料尚未观测；获取量按仅使用已知库存估算。');
  }};
}

function observedNumbers(values) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}
