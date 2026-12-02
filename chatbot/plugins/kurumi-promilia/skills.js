// Skill descriptions plus published native-leaf evidence; uncertain branches are not invented.
import {fail, integer, keysOnly} from './policy.js';
import {ELEMENTS} from './damage.js';
const allElements = ['无', ...ELEMENTS], damageKinds = [1, 2, 3, 4, 6, 7], bases = ['ATK', 'DEF', 'MAXHP'];
const digit = value => '一二三四五六七八九十'.indexOf(value) + 1 || Number(value);
export function baseSkillLevels(detail, requested = {}, primary = true) {
  for (const [id, level] of Object.entries(requested)) {const skill = detail.skills.find(row => row.id === id); if (!skill) fail('unknown_skill'); integer(level, 1, skill.levels.at(-1).level);}
  return Object.fromEntries(detail.skills.map(skill => [skill.id, requested[skill.id] ?? (primary ? 1 : skill.levels.at(-1)?.level || 1)]));
}
export function effectiveSkillLevels(detail, config, requested = {}, primary = true) {
  const levels = baseSkillLevels(detail, requested, primary);
  detail.skills.forEach(skill => {
    const base = levels[skill.id];
    const index = detail.numeric.skills.findIndex(row => row.id === skill.id); let gain = 0;
    if (primary) for (const rank of detail.numeric.ranks.filter(row => row.rank <= config.rank)) for (const rune of rank.runes) if (rank.rank < config.rank || config.runeSlots.includes(rune.slot)) gain += Number(rune.skill[String(index)] || 0);
    levels[skill.id] = Math.min(skill.levels.at(-1)?.level || base, base + gain);
  });
  return levels;
}
function textComponents(description, category, allowBranch = false) {
  const result = [];
  for (const match of description.matchAll(/(\d+(?:\.\d+)?)%(攻击力|防御力|防御|生命值上限|生命上限)(?:的)?([^。；\n]*?伤害)/gu)) {
    const prefix = description.slice(description.lastIndexOf('\n', match.index) + 1, match.index);
    if (/每(?:隔)?[0-9一二三四五六七八九十]*秒|^\s*木棺(?:初始|第二|第三)型[：:]|^\s*(?:啃咬|撕裂|冰锥)[：:]/u.test(prefix)
      || !allowBranch && /可派生|可在[0-9]+秒内施放第二段|再次按攻击键|此时长按|此时.*攻击键/u.test(prefix)) continue;
    const before = description.slice(Math.max(0, match.index - 55), match.index), hits = /造成(?:至多|最多)?([1-9]\d*)次\s*$/u.exec(before) || /([1-9]\d*)击伤害[^。\n]*每击[^。\n]*$/u.exec(before);
    const elements = [...new Set([...match[3].matchAll(/([火风地木冰水雷光暗])(?:属性|与|和)/gu)].map(row => row[1]))];
    result.push({name: `伤害组${result.length + 1}`, basis: match[2].startsWith('防御') ? 'DEF' : match[2].startsWith('生命') ? 'MAXHP' : 'ATK', ratio: Number(match[1]), hits: hits ? Number(hits[1]) : 1,
      type: /真实伤害/u.test(match[3]) ? 'true' : 'normal', element: elements.length ? elements.join('／') : '无', category, canCrit: !/真实伤害/u.test(match[3]), source: 'text-total'});
  }
  return result;
}
const leafElement = group => Number.isInteger(group.damageElementalType) ? allElements[group.damageElementalType] : undefined;
const known = group => Number.isFinite(group.damagePercent) && bases.includes(group.basis) && leafElement(group) !== undefined;
const confirmed = group => group.hits.some(row => row.confirmed && row.count > 0);
const component = (group, category, normalStage) => ({name: group.names.join('／') || '伤害段', basis: group.basis, ratio: group.damagePercent,
  hits: group.hits.find(row => row.confirmed && row.count > 0).count, type: normalStage ? 'normal' : group.damageType === 6 ? 'true' : 'normal', element: leafElement(group),
  sourceKey: group.sourceKey, elementCalFactor: group.elementCalFactor, category, canCrit: normalStage || ![6, 7].includes(group.damageType), source: 'verified-hits'});
function stageNumber(group) {
  const number = group.hits.find(row => row.normalStage !== undefined)?.normalStage; if (number !== undefined) return number;
  const label = /^普攻第(\d+)段$/u.exec(group.actionLabel || ''); if (label) return Number(label[1]);
  if (!group.nativeEvidence || group.actionLabel === '普攻') {
    for (const name of group.names) {const match = /^(?:A(\d+)(?: |$)|普攻(\d+))/u.exec(name); if (match) return Number(match[1] || match[2]);}
    if (group.actionLabel === '普攻') return 1;
  }
}
function applyGrade(preset, skill, grade, kind, rules) {
  const possible = (preset.sourceVersion === rules.gb ? rules.HQ[skill] : [])?.filter(row => row.kind === kind) || [];
  if (!possible.length) return preset;
  const effects = possible.filter(row => grade >= row.grade), applied = new Set();
  const components = preset.components.map(part => {
    const relevant = effects.filter(row => part.source === 'verified-hits' && part.sourceKey && (row.status === 'modeled' || preset.sourceKind === 'native-segment' && row.status === 'segment-only') && row.leafKeys?.includes(part.sourceKey));
    relevant.forEach(row => applied.add(row)); const percent = relevant.reduce((sum, row) => sum + row.percent, 0);
    return percent ? {...part, ratio: part.ratio * (100 + percent) / 100} : part;
  });
  return {...preset, components, multiplierGrade: grade, gradeMultiplierNotes: effects.map(row => `${row.scope} +${row.percent}%：${applied.has(row) ? '仅计已核叶' : '待核，未计入'}${row.reason ? '；' + row.reason : ''}`)};
}
function views(skill) {
  const markers = [...skill.description.matchAll(/【([^】]+)】/gu)], kinds = ['普攻', '重击', '闪击', '跃击', '星鸣技', '星决技', '星携技'];
  let views = markers.filter(row => kinds.includes(row[1])).map(row => ({kind: row[1], text: skill.description.slice(row.index, markers.find(next => next.index > row.index)?.index ?? skill.description.length)}));
  if (!views.length) views = [{kind: skill.kind, text: skill.description}];
  views = views.flatMap(view => {
    const second = /可在[0-9]+秒内施放第二段攻击/u.exec(view.text);
    if (second) {const start = view.text.lastIndexOf('\n', second.index) + 1; return [{...view, text: view.text.slice(0, start), label: view.kind + '·第一段'}, {...view, text: view.text.slice(start), label: view.kind + '·第二段', allowBranch: true}];}
    if (/箭矢命中敌方/u.test(view.text) && /箭矢命中地面/u.test(view.text)) {
      const gains = view.text.split('\n').filter(row => /施放后获得/u.test(row)).join('\n');
      return ['敌方', '地面'].map(kind => ({...view, label: `${view.kind}·命中${kind}`, text: `${new RegExp(`箭矢命中${kind}[^；。\\n]+`, 'u').exec(view.text)?.[0] || ''}。\n${gains}`}));
    }
    return [view];
  });
  if (skill.id === '10101001') views = views.flatMap(view => {
    const bondedLine = line => line.includes('已获得') || line.includes('拥有「与君结缘」');
    if (view.kind === '普攻') return [{...view, text: view.text.split('\n').filter(row => skill.bonded ? bondedLine(row) : !bondedLine(row)).join('\n')}];
    if (view.kind !== '重击') return [view];
    const lines = view.text.split(/\n+/u), first = lines[0], enhanced = lines.find(row => row.startsWith('施放强化重击时')) || '', derived = lines.find(row => skill.bonded ? row.startsWith('若已获得') || row.startsWith('若拥有') : row.startsWith('在普攻最后一段')) || '';
    return [{...view, label: skill.bonded ? '结缘·强化重击' : '重击', text: skill.bonded ? `${enhanced}\n${/获得[1-5]枚风印记/u.exec(first)?.[0] || ''}` : first}, {...view, label: skill.bonded ? '结缘·强化派生重击' : '派生重击', text: derived, allowBranch: true}];
  });
  return views;
}
export function markGains(description) {
  const text = description.split('\n').filter(row => !/^\s*木棺(?:初始|第二|第三)型[：:]|每次|每隔|每秒|若|已获得|拥有/u.test(row)).join('\n'), result = {};
  for (const match of text.matchAll(/获得[^。；\n]*?印记(?:与[火风地木冰水雷光暗]印记)?/gu)) {
    if (/随机|上次|额外|至多|最多/u.test(match[0])) continue;
    const count = /获得(?:各)?([1-5])枚/u.exec(match[0]); if (!count) continue;
    for (const row of match[0].matchAll(/([火风地木冰水雷光暗])(?:印记|(?=[与或、]))/gu)) result[row[1]] = Math.min(5, (result[row[1]] || 0) + Number(count[1]));
  }
  return result;
}
export function skillPresets(skill, gradeRules) {
  const grade = skill.grade || 0, validGrade = hit => grade >= (hit.gradeMin ?? 0) && grade <= (hit.gradeMax ?? 6);
  const groups = skill.groups.map(group => {
    const level = group.levelSourceSkillId ? skill.skillLevels?.[group.levelSourceSkillId] ?? group.parameterLevel ?? 1 : group.parameterLevel ?? 1;
    const parameter = group.damagePercentByLevel?.find(row => row.level === level);
    return {...group, ...(parameter ? {damagePercent: parameter.percent, parameterLevel: level} : {}), hits: group.hits.filter(validGrade)};
  }), castGroups = groups.map(row => ({...row, hits: row.hits.filter(hit => hit.method !== 'native-direct-window')}));
  const sourceVersion = skill.sourceVersion || skill.groups.find(row => row.nativeEvidence)?.nativeEvidence?.sourceVersion;
  const casts = views(skill).map((view, index) => {
    const category = view.kind === '闪击' ? '其他' : view.kind, textParts = textComponents(view.text, category, view.allowBranch);
    const relevant = castGroups.filter(row => (row.actionLabel === view.kind || row.hits.some(hit => hit.castKind === view.kind) || view.kind === '普攻' && /^普攻第\d+段$/u.test(row.actionLabel || '')) && Number.isFinite(row.damagePercent) && bases.includes(row.basis) && damageKinds.includes(row.damageType));
    const stagesText = view.kind === '普攻' ? /(?:至多|最多|变为)([一二三四五六七八九十1-9])段/u.exec(view.text)?.[1] : undefined, stageCount = stagesText ? digit(stagesText) : 0;
    const normalChain = stageCount ? {count: stageCount, total: stageCount, ...(skill.id === '10101001' ? {bonded: Boolean(skill.bonded)} : {})} : undefined;
    const stages = normalChain ? Array.from({length: stageCount}, (_, i) => {
      const candidates = castGroups.filter(row => stageNumber(row) === i + 1 && damageKinds.includes(row.damageType) && row.nativeEvidence?.state !== 'removed');
      return candidates.filter(row => {
        const windows = row.nativeEvidence?.formWindows;
        if (!row.actionSkillId || !windows?.length || row.hits.some(hit => hit.confirmed)) return true;
        const confirmedWindows = candidates.filter(other => other.actionSkillId === row.actionSkillId && other.hits.some(hit => hit.confirmed && hit.method === 'native-chain-composition')).flatMap(row => row.nativeEvidence?.formWindows || []);
        return !confirmedWindows.length || windows.some(window => confirmedWindows.some(other => other.playerSkillId === window.playerSkillId));
      });
    }) : undefined;
    const normalStages = stages?.map(rows => skill.id === '10101001' && skill.bonded || !rows.length || rows.some(row => !confirmed(row) || !known(row)) ? null : rows.map(row => component(row, '普攻', true)));
    const uncertain = Boolean(normalStages?.some(row => row === null)), leaves = (stages?.flat() || relevant).filter(row => confirmed(row) && known(row));
    const textTotal = textParts.reduce((sum, row) => sum + row.ratio * row.hits, 0), nativeTotal = leaves.reduce((sum, row) => sum + row.damagePercent * row.hits.find(row => row.confirmed && row.count > 0).count, 0);
    const matches = leaves.length > 0 && textParts.length > 0 && Math.abs(nativeTotal - textTotal) <= Math.max(1, .51 * textParts.reduce((sum, row) => sum + row.hits, 0)) && new Set(textParts.map(row => row.basis)).size === 1 && !uncertain;
    const nativeChain = Boolean(stages) && !uncertain && stages.every((rows, i) => rows.every(row => row.hits.some(hit => hit.confirmed && hit.method === 'native-chain-composition' && hit.normalStage === i + 1)));
    const nativeCast = !stages && relevant.length > 0 && relevant.every(row => known(row) && row.hits.some(hit => hit.confirmed && hit.method === 'native-cast-composition' && hit.castKind === view.kind));
    const useNative = !(normalChain && skill.id === '10101001') && (matches || nativeChain || nativeCast);
    let parts = useNative ? leaves.map(row => component(row, category)) : textParts;
    const notes = [];
    const castNotice = useNative ? leaves.flatMap(row => row.hits).find(row => row.castLabel && row.castKind === view.kind) : undefined;
    if (castNotice?.castNotice) notes.push(castNotice.castNotice);
    const gradeHits = skill.groups.flatMap(row => row.hits).filter(hit => hit.castKind === view.kind && (hit.gradeMin !== undefined || hit.gradeMax !== undefined)); let gradeRange;
    if (gradeHits.length) {
      let min = 0, max = 6;
      for (const hit of gradeHits) {const low = hit.gradeMin ?? 0, high = hit.gradeMax ?? 6; if (validGrade(hit)) {min = Math.max(min, low); max = Math.min(max, high);} else if (grade < low) max = Math.min(max, low - 1); else min = Math.max(min, high + 1);}
      gradeRange = [min, max]; notes.push('原生组合绑定当前定弦分支，跨分支须重新添加。');
    }
    if (/每(?:隔)?[0-9一二三四五六七八九十]*秒|木棺(?:初始|第二|第三)型|啃咬[：:]/u.test(view.text)) notes.push('未自动叠加召唤物各形态、独立攻击和周期伤害。');
    if (parts.length && !useNative) notes.push('正文合计的1次表示整次施放，不等于实际命中1次。');
    if ((nativeChain || nativeCast) && !matches) notes.push(`原生参数合计${nativeTotal}%，正文${textTotal}%；按原生叶计算，不缩放。`);
    const inherited = relevant.find(row => row.damagePercentByLevel?.length && row.levelSourceSkillId); if (inherited) notes.push(`后续攻击取普攻有效Lv${inherited.parameterLevel || 1}，不沿用当前技能等级。`);
    const incomplete = parts.some(row => row.element.includes('／')) || !parts.length && (/造成(?!的)[^。；\n]*伤害/u.test(view.text) || uncertain || relevant.some(row => !known(row)));
    if (sourceVersion === '3217420' && !useNative && parts.length && (uncertain || relevant.some(row => row.nativeEvidence?.change === 'changed'))) notes.push('原生整招待核，本预设采用公测正文。');
    if (parts.length > 1 && /若|拥有|已获得|强化|第二型|第三型/u.test(view.text) && !matches && view.kind === '重击') {parts = parts.slice(0, 1); notes.push('默认普通重击，强化与派生分支不相加。');}
    if (normalChain && skill.id === '10101001') {if (skill.bonded) parts = textComponents(view.text, '普攻'); notes.push('结缘与普通普攻分开；末段印记按完整链计算。');}
    return applyGrade({id: `${skill.id}:${index}`, label: castNotice?.castLabel || view.label || view.kind, description: view.text,
      components: incomplete ? [] : parts, notes, incomplete, ...(incomplete ? {incompleteReason: '缩放基准、命中组合或元素归属待核，暂不能加入计算。'} : {}), gradeRange, normalChain, normalStages,
      requiresXiaoyuFinisher: skill.id === '10101001' && Boolean(view.label?.includes('派生')), xiaoyuBonded: skill.id.startsWith('101010') ? Boolean(skill.bonded) : undefined,
      trigger: view.kind === '星携技' ? /离场时触发/u.test(view.text) ? 'exit' : 'enter' : undefined,
      markGains: markGains(view.text), sourceVersion, sourceKind: useNative && parts.some(row => row.source === 'verified-hits') ? 'native-cast' : 'text-total'}, skill.id, grade, view.kind, gradeRules);
  });
  const segments = [];
  if (skill.kind !== '星携技') for (const group of groups) {
    const evidence = group.nativeEvidence, element = leafElement(group), formula = evidence?.formula;
    if (evidence?.state !== 'confirmed' || !formula?.parameters || element === undefined || !Number.isFinite(group.damagePercent) || !group.basis || ![1, 2, 3, 4].includes(group.damageType)) continue;
    const label = group.actionLabel || '', category = label === '闪击' ? '其他' : ['重击', '跃击'].includes(label) ? label : label.startsWith('普攻') ? '普攻' : skill.kind;
    const effects = skill.sourceVersion === gradeRules.gb || evidence.sourceVersion === gradeRules.gb ? gradeRules.HQ[skill.id] || [] : [];
    if (formula.ids[0] !== 1 || ![2, 23, 101, 104].includes(formula.ids[1]) || ![0, 201].includes(formula.ids[2])
      || formula.ids[1] === 2 && [16, 17, 18, 20].some(i => formula.parameters[i] !== 0 && !effects.some(row => row.kind === category && row.parameter?.charCodeAt(0) === 65 + i && 100 * row.percent === formula.parameters[i] && group.sourceKey && row.leafKeys?.includes(group.sourceKey)))) continue;
    const windows = new Map();
    for (const window of evidence.formWindows) {
      if (window.hitCount !== 1 || window.startFrame === null || window.condition !== '活动轨道且单目标接触命中') continue;
      if (skill.id === '10101001') {
        const basename = group.sourceKey?.toLowerCase().split('/').at(-1), mode = {'ast_101010000.asset|0': [false, '0'], 'ast_101010124.asset|0': [true, '1'], 'ast_101010134.asset|0': [true, '1']}[basename];
        if (group.actionSkillId !== '10101001' || !mode || mode[0] !== Boolean(skill.bonded) || window.playerSkillId !== mode[1]) continue;
      }
      const key = `${window.formIndex}:${window.trackGroup}`, list = windows.get(key) || []; list.push(window); windows.set(key, list);
    }
    for (const [key, rows] of windows) segments.push(applyGrade({id: `${skill.id}:segment:${group.index}:${key}`, label: `原生单段·${group.names.join('／') || label}`, description: '', sourceVersion: evidence.sourceVersion, sourceKind: 'native-segment', markGains: {},
      notes: ['仅单目标接触窗口，不代表完整施放。'], components: [{name: group.names.join('／') || label || '伤害段', basis: group.basis, ratio: group.damagePercent, hits: rows.length, type: 'normal', element, category,
        sourceKey: group.sourceKey, elementCalFactor: group.elementCalFactor, canCrit: true, source: 'verified-hits'}]}, skill.id, grade, category, gradeRules));
  }
  return [...casts, ...segments];
}
export function selectStages(preset, count, ratios = {}) {
  if (!preset.normalChain) return {...preset, pendingStages: []};
  integer(count, 1, preset.normalChain.total);
  const pending = [], parts = [], first = preset.components[0], singleElement = new Set(preset.components.map(row => row.element)).size === 1;
  for (let i = 0; i < count; i++) {
    const ratio = ratios[String(i + 1)];
    if (Number.isFinite(ratio) && ratio >= 0 && first && singleElement) parts.push({...first, name: `普攻第${i + 1}段`, ratio, hits: 1, source: 'text-total'});
    else if (preset.normalStages?.[i]) parts.push(...preset.normalStages[i]); else pending.push(i + 1);
  }
  const full = count === preset.normalChain.total && Object.keys(ratios).length === 0;
  return {...preset, incomplete: full && preset.incomplete, label: `普攻前${count}段`, normalChain: {...preset.normalChain, count}, components: full ? preset.components : parts,
    pendingStages: full ? [] : pending, markGains: count === preset.normalChain.total ? preset.markGains : {}, sourceKind: full ? preset.sourceKind : Object.keys(ratios).length ? 'manual-stages' : 'native-cast'};
}
export function consumeOptions(description, heroId, skillId, grade, stageCount) {
  const result = new Map();
  for (const match of description.matchAll(/消耗[^。；\n]+/gu)) {
    if (stageCount !== undefined) {
      const prefix = description.slice(Math.max(description.lastIndexOf('\n', match.index) + 1, description.lastIndexOf('。', match.index) + 1), match.index);
      const stage = /第([一二三四五六七八九十1-9])段/u.exec(prefix)?.[1];
      if (/追击|派生/u.test(prefix) || stageCount < (stage ? digit(stage) : 0)) continue;
    }
    const text = match[0], count = /消耗(?:至多|最多)?(?:各)?([1-5])枚/u.exec(text);
    if (!count || !text.includes('超限伤害')) continue;
    const perMarkHit = /每消耗1枚印记造成1次|造成各[2-5]次[^。；\n]*超限伤害/u.test(text);
    const elements = [...text.matchAll(/([火风地木冰水雷光暗])(?:印记|(?=[与或、]))/gu)].map(row => row[1]);
    for (const element of elements) {
      const max = heroId === '101010' && skillId === '10101001' && grade >= 6 && element === '风' ? 2 : Number(count[1]), previous = result.get(element);
      if (!previous || previous.max < max || previous.max === max && perMarkHit && !previous.perMarkHit) result.set(element, {element, max, choice: text.includes('或') ? elements.join('或') : undefined, ...(perMarkHit ? {perMarkHit: true} : {})});
    }
  }
  return [...result.values()];
}
export function skillActions(detail, config, requested, gradeRules, selection = {}) {
  keysOnly(selection, ['skillId', 'presetId', 'bonded', 'stageCount', 'stageRatios']);
  const levels = effectiveSkillLevels(detail, config, requested), selected = selection.skillId ? detail.skills.filter(row => row.id === selection.skillId) : detail.skills;
  if (!selected.length) fail('unknown_skill');
  return {effectiveLevels: levels, presets: selected.flatMap(skill => {
    const level = skill.levels.find(row => row.level === levels[skill.id]) || skill.levels[0];
    let presets = skillPresets({id: skill.id, kind: skill.kind, description: level.description, groups: level.breakInfo?.damageDetails?.groups || [], grade: config.grade, bonded: selection.bonded || false, skillLevels: levels}, gradeRules);
    if (selection.presetId) presets = presets.filter(row => row.id === selection.presetId);
    return presets.map(preset => {
      if (!preset.normalChain && (selection.stageCount !== undefined || Object.keys(selection.stageRatios ?? {}).length)) fail('invalid_stage_selection');
      if (Object.keys(selection.stageRatios ?? {}).some(key => !/^[1-9]\d*$/u.test(key) || Number(key) > (selection.stageCount ?? preset.normalChain?.total ?? 0))) fail('invalid_stage_selection');
      if (preset.normalChain) preset = selectStages(preset, selection.stageCount ?? preset.normalChain.total, selection.stageRatios || {});
      const first = preset.components[0], segment = preset.sourceKind === 'native-segment';
      return {...preset, skillId: skill.id, effectiveLevel: levels[skill.id], usable: !preset.incomplete && !preset.pendingStages?.length,
        action: {id: preset.id, name: preset.label, gradeRange: preset.gradeRange, normalChain: preset.normalChain, requiresXiaoyuFinisher: preset.requiresXiaoyuFinisher,
          xiaoyuBonded: preset.xiaoyuBonded, components: preset.components, trigger: preset.trigger, castSkillId: segment ? undefined : skill.id, multiplierGrade: preset.multiplierGrade,
          castSourceVersion: preset.sourceVersion, castSourceKind: preset.sourceKind, markGains: preset.markGains,
          consumeOptions: segment ? undefined : consumeOptions(preset.description || '', detail.id, skill.id, config.grade, preset.normalChain?.count),
          basis: first?.basis || 'ATK', ratio: first?.ratio ?? 0, hits: first?.hits ?? 0, buffs: [], type: first?.type || 'normal', element: first?.element || '无', category: first?.category || '其他', canCrit: first?.canCrit ?? true, broken: false, part: 100, advantage: 0}};
    });
  })};
}
