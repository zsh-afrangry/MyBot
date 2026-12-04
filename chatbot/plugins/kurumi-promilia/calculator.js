// Trusted data orchestration only. No URLs, paths, JavaScript, SQL or user formulas as inputs.
import {OPERATIONS, validateShape} from './calculation-contracts.js';
import {citations, pointer} from './content.js';
import {heroStats, petStats, equipmentStats, enemyStats, breakPreview, counterPreview} from './numeric.js';
import {capture, connectionForce, training} from './probability.js';
import {production, collection, collectionFacilities} from './production.js';
import {progressionCost, progressionDefaults, mergeCosts, sourceBudget} from './progression.js';
import {ranch} from './ranch.js';
import {baseSkillLevels, effectiveSkillLevels, skillActions} from './skills.js';
import {battleEffects, damagePanel} from './buffs.js';
import {damageSequence, ELEMENTS} from './damage.js';
import {resetCalendar} from './calendar.js';
import {canonical, digest} from './store.js';
import {MODEL_VERSION, fail, object, keysOnly, validateJSON} from './policy.js';
import {ACCOUNT_OPERATIONS, accountGrounding} from './account-grounding.js';

const empty = value => value ?? {};
const unique = values => {if (new Set(values).size !== values.length) fail('duplicate_selection');};
function validateNeeds(needs) {for (const key of Object.keys(needs)) if (!/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/u.test(key)) fail('invalid_material_key');}
function validateMarks(values = {}) {if (Object.keys(values).some(key => !ELEMENTS.includes(key))) fail('invalid_input');}
function validateWork(model, config = {}, kind) {
  const ids = (rows, values = []) => {unique(values); if (values.some(id => !rows.some(row => row.id === id))) fail('unknown_production_effect');};
  if (kind === 'ranch') {
    if (config.caretakerId && !model.caretakers.some(row => row.id === config.caretakerId)) fail('unknown_worker');
    if (config.homeLevel && !model.homeLevels.some(row => row.level === config.homeLevel)) fail('invalid_home_level');
    ids(model.pets, (config.configuration ?? []).map(row => row.id)); ids(model.technology, config.technologyIds);
  } else {
    for (const [id, value] of Object.entries(config.facilities ?? {})) {
      const facility = model.facilities.find(row => row.id === id); if (!facility) fail('unknown_facility');
      const worker = model.workers.find(row => row.id === value.workerId);
      if (value.workerId && (!worker || !worker.labor.some(row => row.id === facility.laborId))) fail('invalid_labor');
      ids(model.technology, value.technologyIds); ids(model.world.filter(row => facility.worldIds.includes(row.id)), value.worldIds);
    }
    validateNeeds(config.assignments ?? {});
    for (const id of Object.values(config.assignments ?? {})) if (!model.facilities.some(row => row.id === id)) fail('unknown_facility');
  }
  const selections = kind === 'ranch' ? [config] : Object.values(config.facilities ?? {});
  for (const [index, value] of selections.entries()) if (value.talentId) {
    const talent = model.production.talents.find(row => row.id === value.talentId); if (!talent) fail('unknown_production_effect');
    const worker = kind === 'ranch' ? model.caretakers.find(row => row.id === config.caretakerId) : model.workers.find(row => row.id === value.workerId);
    const labor = kind === 'ranch' ? '9' : model.facilities.find(row => row.id === Object.keys(config.facilities)[index]).laborId;
    if (!worker || talent.laborId !== labor || !worker.talentGroups.some(row => row.id === talent.groupId && talent.level >= row.min && talent.level <= row.max)) fail('invalid_worker_talent');
  }
}
function validateBudget(model, config, choices) {
  unique(config.staminaSources ?? []);
  if (config.staminaSources?.some(id => !model.staminaSources.some(row => row.id === id))) fail('unknown_stamina_source');
  for (const id of Object.keys(config.yieldOverrides ?? {})) if (!model.farms.some(row => row.id === id)) fail('unknown_farm');
  for (const values of Object.values(config.yieldOverrides ?? {})) validateNeeds(values);
  validateNeeds(config.periodOverrides ?? {});
  for (const [key, value] of Object.entries(choices)) {
    if (value === 'auto') continue;
    if (model.farms.some(row => row.id === value && ((row.yields[key] ?? 0) > 0 || (config.yieldOverrides?.[value]?.[key] ?? 0) > 0 || key === 'exp:shared' && model.expItems.some(item => row.yields['3:' + item.id] > 0)))) continue;
    if (value === 'craft' && model.recipes[key] || value === 'ranch' && model.ranch.pets.some(row => row.outputs.some(item => item.key === key))) continue;
    if (value === 'home-collection' && collectionFacilities(model.homeCollection, key).length) continue;
    if ((model.equipmentCrafts?.[key] ?? []).some(row => value === 'home:' + row.id) || (model.periodic[key] ?? []).some(row => value === 'periodic:' + row.id)) continue;
    fail('unknown_material_source');
  }
}
function finiteOutput(value) {
  const walk = row => {
    if (typeof row === 'number' && !Number.isFinite(row)) fail('model_data_missing');
    if (row && typeof row === 'object') for (const child of Object.values(row)) walk(child);
  };
  walk(value);
  // Strip optional undefined properties; nothing non-JSON enters the private result store.
  return JSON.parse(JSON.stringify(value));
}
export async function calculate(service, args, options = {}) {
  const contract = OPERATIONS[args.operation]; if (!contract) fail('unknown_operation');
  if (Boolean(args.input) === Boolean(args.batch)) fail('invalid_input');
  const raw = args.batch ?? [args.input];
  if (!Array.isArray(raw) || !raw.length || raw.length > 20) fail('invalid_input');
  // Heavy sequence impacts are quadratic; bound the whole call, not just each candidate.
  if (args.operation === 'battle' && raw.length > 5 || args.operation === 'progression' && raw.length > 10) fail('batch_too_large');
  if (args.useAccount && !options.account) fail('account_not_found');
  if (args.useAccount && !ACCOUNT_OPERATIONS.includes(args.operation)) fail('account_operation_unsupported');
  const grounding = args.useAccount ? accountGrounding(options.account) : null;
  const snapshots = new Map(), references = new Map();
  const resolve = (value, depth = 0) => {
    if (depth > 24) fail('input_too_large');
    if (object(value) && Object.hasOwn(value, '$result')) {
      keysOnly(value, ['$result', 'path'], ['$result', 'path']);
      const record = options.getResult?.(value.$result); if (!record) fail('result_not_found');
      if (record.modelVersion !== MODEL_VERSION) fail('result_version_changed');
      references.set(value.$result, {resultId: value.$result, modelVersion: record.modelVersion, sources: record.sources});
      return structuredClone(pointer(record, value.path));
    }
    if (Array.isArray(value)) return value.map(row => resolve(row, depth + 1));
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, row]) => [key, resolve(row, depth + 1)]));
    return value;
  };
  const take = async target => {
    const key = JSON.stringify(target);
    if (!snapshots.has(key)) snapshots.set(key, await service.target(target, options));
    const data = snapshots.get(key).data;
    const version = data.sourcePackageVersion ?? data.sourceVersion;
    if (version && !String(version).includes('3217420')) fail('adapter_update_required');
    return data;
  };
  const resource = name => take({resource: name});
  const hero = async (id, config) => {
    const [detail, model] = await Promise.all([take({module: 'hero', id}), resource('hero-loadout')]);
    if (!detail.numeric || !Array.isArray(detail.skills)) fail('model_data_missing');
    return {detail, panel: heroStats(detail.numeric, model, empty(config)), model};
  };
  const items = [];
  for (const [index, candidate] of raw.entries()) {
    options.signal?.throwIfAborted();
    const prefix = args.batch ? '/items/' + index + '/input' : '/input';
    const resolved = resolve(candidate);
    let schema = contract.input;
    if (grounding && args.operation === 'progression') {
      const inventory = schema.properties.inventory;
      if (resolved?.inventory !== undefined) validateShape(inventory, resolved.inventory);
      schema = {...schema, properties: {...schema.properties, inventory: {...inventory, max: 1000000}}};
    }
    const grounded = grounding ? await grounding.apply(args.operation, resolved, prefix, {take, resource, contract: schema}) : resolved;
    const input = validateShape(schema, grounded); let output, normalizedInput = input;
    if (!grounding && args.operation === 'pet_stats' && input.petGuid !== undefined) fail('invalid_input');
    if (args.operation === 'reset') {
      normalizedInput = {period: 'daily', firstMonthSkip: false, ...input}; output = resetCalendar(await resource('reset-calendar'), normalizedInput);
    } else if (args.operation === 'hero_stats') {
      const {panel} = await hero(input.heroId, input.config); normalizedInput = {...input, config: panel.config}; output = panel;
    } else if (args.operation === 'equipment_stats') {
      const model = await resource('hero-loadout'), row = model.equipment.find(row => row.id === input.equipmentId); if (!row) fail('entity_not_in_catalog');
      normalizedInput = {level: 0, quality: 1, profession: '', ...input}; output = {main: equipmentStats(row, normalizedInput, normalizedInput.profession)};
    } else if (args.operation === 'pet_stats') {
      const [detail, model] = await Promise.all([take({module: 'pet', id: input.petId}), resource('pet-attribute-model')]);
      if (!detail.numeric || !detail.petAttributeModel || !detail.petProgress?.pulse?.stages) fail('model_data_missing');
      output = petStats(detail.numeric, detail.petAttributeModel, model, detail.petProgress.pulse.stages.flatMap(row => row.nodes), empty(input.config)); normalizedInput = {...input, config: output.config};
    } else if (args.operation === 'enemy_stats') {
      const detail = await take({module: 'enemy', id: input.enemyId}); if (!detail.enemyStats) fail('model_data_missing');
      normalizedInput = {level: 1, players: 1, ...input}; output = enemyStats(detail.enemyStats, normalizedInput);
    } else if (args.operation === 'break' || args.operation === 'counter') {
      const rules = await resource('break-rules');
      normalizedInput = args.operation === 'break' ? {breakPercent: 0, breakValue: 0, tagBonusPercent: 0, targetWeaknessPercent: 100, targetElementWeaknessPercent: 100, suppressionEnabled: false, levelDeficit: 0, minClamp: -1, maxClamp: -1, currentRemainingStance: null, ...input}
        : {tier: 'standard', maxStance: rules.S$.referenceMaxStance, absorptionMultiplier: 1, ...input};
      output = args.operation === 'break' ? breakPreview(rules, normalizedInput) : counterPreview(rules, normalizedInput);
    } else if (args.operation === 'capture' || args.operation === 'connection_force') {
      const data = await resource('capture');
      normalizedInput = args.operation === 'capture' ? {cake: false, surveyLevel: 1, attempts: [], ...input} : {talentIds: [], ...input};
      unique(normalizedInput.cardIds ?? normalizedInput.talentIds ?? []);
      output = args.operation === 'capture' ? capture(data, normalizedInput) : connectionForce(data, normalizedInput);
    } else if (args.operation === 'training') {
      const model = await resource('training'); normalizedInput = {forms: input.forms.map(form => ({finite: false, donorCount: null, ...form}))}; output = training(model, normalizedInput.forms);
    } else if (args.operation === 'production') {
      const model = await resource('pet-production'); normalizedInput = {score: 1, talentIds: [], technologyIds: [], worldBuildingIds: [], playerLevel: 100, baseSeconds: null, working: true, ...input,
        conditions: {'2024': '1', '2023': '1', '1021': '1', ...input.conditions}};
      output = production(model, normalizedInput);
    } else if (args.operation === 'progression' || args.operation === 'ranch' || args.operation === 'collection') {
      const model = await resource('progression-planner');
      if (args.operation === 'progression') {
        normalizedInput = {inventory: {}, choices: {}, config: {}, ...input}; validateNeeds(normalizedInput.inventory); validateNeeds(normalizedInput.choices);
        const config = normalizedInput.config;
        validateBudget(model, config, normalizedInput.choices);
        validateWork(model.ranch, config.ranch, 'ranch'); validateWork(model.homeCollection, config.homeCollection, 'collection');
        const targets = input.targets.map(target => {
          const row = model.catalog[target.module]?.find(row => row.id === target.id); if (!row) fail('entity_not_in_catalog');
          const form = {...progressionDefaults(row, target.module), ...target}; return {input: form, ...progressionCost(model, form)};
        });
        normalizedInput.targets = targets.map(row => row.input);
        const costs = mergeCosts(targets.map(row => row.costs)); output = {targets, costs, budget: sourceBudget(model, costs, normalizedInput.inventory, normalizedInput.choices, config)};
        grounding?.noteUnknownInventory(prefix, output.budget, input.inventory, model);
      } else {
        normalizedInput = {config: {}, playerLevel: 1, ...input}; validateNeeds(input.needs);
        validateWork(args.operation === 'ranch' ? model.ranch : model.homeCollection, normalizedInput.config, args.operation);
        output = args.operation === 'ranch' ? ranch(model.ranch, input.needs, normalizedInput.config, normalizedInput.playerLevel) : collection(model.homeCollection, input.needs, normalizedInput.config, normalizedInput.playerLevel);
      }
    } else if (args.operation === 'skills') {
      const {detail, panel} = await hero(input.heroId, input.config), rules = await resource('grade-rules');
      normalizedInput = {selection: {}, ...input, skillLevels: baseSkillLevels(detail, input.skillLevels), config: panel.config};
      output = skillActions(detail, panel.config, normalizedInput.skillLevels, rules, normalizedInput.selection);
      if (!output.presets.length) fail('unknown_preset');
    } else if (args.operation === 'battle') {
      unique(input.members.map(row => row.heroId));
      const members = [];
      for (const [index, member] of input.members.entries()) {
        if (index > 0 && member.config?.equipment?.some(row => row.id)) fail('support_equipment_not_modeled');
        if (index === 0 && (member.setId || member.secondSetId || member.setPieces) || member.secondSetId && (!member.setId || member.setPieces !== 2 || member.secondSetId === member.setId) || member.setPieces && !member.setId) fail('invalid_input');
        const {detail, panel} = await hero(member.heroId, member.config);
        members.push({...member, detail, panel, skillLevels: baseSkillLevels(detail, member.skillLevels, index === 0),
          defaultedSkills: detail.skills.filter(skill => member.skillLevels?.[skill.id] === undefined).map(skill => skill.id)});
      }
      const [model, gradeRules, damageRules] = await Promise.all([resource('hero-loadout'), resource('grade-rules'), resource('damage-rules')]);
      const effects = battleEffects(model, members);
      for (const member of members) for (const key of Object.keys(member.effectStacks ?? {})) if (!effects.stackGroups.find(row => row.heroId === member.heroId).groups.includes(key)) fail('unknown_effect_group');
      const seriesIds = effects.series.map(row => row.id);
      for (const ids of [input.enabledSeries ?? [], input.disabledSeries ?? []]) {unique(ids); if (ids.some(id => !seriesIds.includes(id))) fail('unknown_effect_series');}
      const enabledSeries = (input.enabledSeries ?? effects.series.filter(row => !row.defaultOff).map(row => row.id)).filter(id => !input.disabledSeries?.includes(id));
      const primary = members[0], actions = (input.actions ?? []).map((entry, index) => {
        if (Boolean(entry.manual) === Boolean(entry.skillId)) fail('invalid_input');
        let action;
        if (entry.manual) {
          if (entry.presetId || entry.stageCount || entry.stageRatios || entry.bonded) fail('invalid_input');
          action = {canCrit: entry.manual.type !== 'true', ...entry.manual};
        } else {
          const selection = Object.fromEntries(['skillId', 'presetId', 'bonded', 'stageCount', 'stageRatios'].filter(key => entry[key] !== undefined).map(key => [key, entry[key]]));
          const presets = skillActions(primary.detail, primary.panel.config, primary.skillLevels ?? {}, gradeRules, selection).presets;
          if (presets.length !== 1) fail('choose_skill_preset', {presets: presets.map(row => ({id: row.id, label: row.label, usable: row.usable}))});
          if (!presets[0].usable) fail('skill_model_incomplete'); action = presets[0].action;
        }
        const flags = Object.fromEntries(['broken', 'part', 'advantage', 'pursuitStacks', 'delaySeconds', 'marksBefore', 'markGains', 'consumeOptions'].filter(key => entry[key] !== undefined).map(key => [key, entry[key]]));
        validateMarks(entry.marksBefore); validateMarks(entry.markGains);
        return {...action, broken: false, part: 100, advantage: 0, ...flags, id: `action:${index + 1}`};
      });
      validateMarks(input.initialMarks);
      normalizedInput = {actions: [], initialMarks: {}, impacts: true, ...input, members: members.map(member => ({heroId: member.heroId, config: member.panel.config, skillLevels: member.skillLevels ?? {}, effectStacks: member.effectStacks ?? {},
        ...(member.setId ? {setId: member.setId, setPieces: member.setPieces ?? 4} : {}), ...(member.secondSetId ? {secondSetId: member.secondSetId} : {})})),
        enabledSeries, target: {defense: 500, level: 60, elementResistance: 0, resistance: 0, suppression: false, pursuitStacks: 0, ...input.target}};
      output = {panels: members.map(member => member.panel), memberSkillLevels: members.map((member, index) => ({heroId: member.heroId, role: index === 0 ? 'primary' : 'support',
        base: member.skillLevels, effective: effectiveSkillLevels(member.detail, member.panel.config, member.skillLevels, index === 0), defaultedSkills: member.defaultedSkills})), effects, enabledSeries, actions,
        sequence: damageSequence(actions, damagePanel(primary.panel), effects.buffs, effects.sources, normalizedInput.target, damageRules, enabledSeries, normalizedInput.initialMarks, normalizedInput.impacts),
        notice: '同版Wiki盾前估算。memberSkillLevels列明各成员实际基础/有效技能级；辅助省略项取资料最高级，不等于基础1级，低练度须显式指定后重算。对比与保存的伤害用sequence.totals（逐命中round-to-even后汇总）；parts[].unrounded是舍入诊断，不能替代汇总或与其混比。保留两位小数展示。条件按启用目录试算，不代表已触发或实际账号；未核实元素、分段或定弦分支拒绝结算，不证明游戏全部机制。'};
    }
    if (output === undefined) fail('unknown_operation');
    items.push(finiteOutput({input: canonical(normalizedInput), output}));
  }
  // References can be reused as explicit inputs, but never silently mixed with a newer dataset.
  const sources = [...snapshots.values()].map(snapshot => ({...citations(snapshot), stale: snapshot.stale, ...(snapshot.warning ? {warning: snapshot.warning} : {})}));
  for (const ref of references.values()) for (const old of ref.sources ?? []) {
    // Several independently extracted models can come from one script URL. Compare the
    // same data partition, not whichever URL match happens to be first. Ambiguous legacy
    // references without a partition key stay fail-closed rather than guessing a match.
    const current = sources.filter(row => old.sourceKey ? row.sourceKey === old.sourceKey : row.resourceUrl === old.resourceUrl);
    if (current.some(row => row.resourceUrl !== old.resourceUrl || row.sha256 !== old.sha256 || old.rawSha256 && row.rawSha256 !== old.rawSha256)) fail('result_source_changed');
  }
  const result = {modelVersion: MODEL_VERSION, operation: args.operation, sources, references: [...references.values()],
    ...(grounding ? {nature: 'account-grounded-calculation', accountSnapshot: grounding.snapshot} : {nature: 'hypothetical-private-calculation'}),
    inputHash: digest(canonical(items.map(row => row.input))), dataHash: digest(sources.map(row => [row.sourceKey, row.resourceUrl, row.sha256, row.rawSha256]).sort()),
    ...(args.batch ? {items} : items[0])};
  validateJSON(result, {maxBytes: 16 * 1024 * 1024, maxNodes: 1000000});
  return result;
}
