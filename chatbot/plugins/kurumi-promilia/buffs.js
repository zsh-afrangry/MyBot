// Modeled conditional effects. Source texts are data; only reviewed typed effects enter formulas.
import {dedupeBuffs} from './damage.js';
import {effectiveSkillLevels} from './skills.js';
import {fail} from './policy.js';
const rule = (id, kind, value, extra = {}) => ({id, kind, value, ...extra});
const pct = phrase => new RegExp(`${phrase}(?:提高|提升|增加)([\\d.]+)%`, 'u');
const atk = pct('攻击力'), damage = pct('(?:造成的)?伤害'), elem = pct('属性伤害'), overload = pct('超限(?:伤害)?强度');
const crit = pct('[暴爆]击率'), critDamage = pct('[暴爆]击伤害'), flatOverload = /超限强度(?:提高|增加)([\d.]+)点/u;
const rules = {
  '10101061': [rule('攻击提高', 'statPercent', pct('自身攻击力'), {scope: 'self', maxStacks: 4}), rule('与君结缘', 'overloadPercent', pct('自身超限强度'), {scope: 'self'})],
  '10100301': [rule('灼灼', 'overloadPercent', pct('全队超限强度'), {maxStacks: 2, group: '寒悠悠:灼灼'})],
  '10100312': [rule('灼灼', 'overloadPercent', 8, {minGrade: 4, maxStacks: 2, group: '寒悠悠:灼灼'})],
  '10100313': [rule('继承超限强度', 'overloadPercent', pct('(?:自身|全队)超限强度')), rule('灼灼', 'overloadPercent', 8, {defaultStacks: 2, maxStacks: 2, group: '寒悠悠:灼灼'})],
  '10100322': [rule('灼灼', 'overloadPercent', pct('全队超限强度'), {maxStacks: 2, group: '寒悠悠:灼灼'})],
  '10100361': [rule('继承火增伤', 'element', pct('火属性伤害'), {elements: ['火']})],
  '10100713': [rule('火地增伤', 'element', /火属性(?:伤害)?与地属性伤害提高([\d.]+)%/u, {elements: ['火', '地']})],
  '10100761': [rule('重击增伤', 'damage', pct('重击伤害'), {categories: ['重击'], maxStacks: 3})],
  '10101413': [rule('全队增伤', 'damage', pct('全队(?:造成的)?伤害'))],
  '10101461': [rule('全队攻击', 'statPercent', pct('全队攻击力'), {maxStacks: 3, optional: true}), rule('全队全属性增伤', 'element', pct('全队全属性伤害'), {maxStacks: 3, optional: true})],
  '10200122': [rule('反击全队攻击', 'statPercent', pct('自身攻击力'), {minGrade: 4, optional: true})],
  '10700201': [rule('荆棘', 'defenseReduction', /防御力降低([\d.]+)%/u, {group: '米砂:荆棘'})],
  '10700213': [rule('印记对应增伤', 'element', /(?:对应属性伤害增加|风属性伤害和木属性伤害提高)([\d.]+)%/u, {elements: ['木', '风']})],
  '10700222': [rule('荆棘', 'defenseReduction', /防御力降低([\d.]+)%/u, {group: '米砂:荆棘', optional: true})],
  '10700261': [rule('种子对应增伤', 'element', pct('风属性伤害'), {elements: ['木', '风'], maxStacks: 4})],
  '10700313': [rule('减防', 'defenseReduction', /防御力降低([\d.]+)%/u, {optional: true}), rule('敌方易伤', 'vulnerability', pct('使敌方受到的伤害'), {optional: true})],
  '10800201': [rule('减防', 'defenseReduction', /(?:防御力降低|降低敌方防御力)([\d.]+)%/u)],
  '10800212': [rule('全队暴击', 'critRate', pct('全队[暴爆]击率'))], '10800213': [rule('全队暴击', 'critRate', pct('全队[暴爆]击率'))],
  '10800261': [rule('治疗暴伤', 'critDamage', critDamage)],
  '10800313': [rule('继承雷增伤', 'element', pct('雷属性伤害'), {elements: ['雷']})], '10800361': [rule('继承攻击', 'statPercent', pct('自身攻击力'))],
  '10800512': [rule('防御转攻击', 'statFlat', /自身防御力([\d.]+)%的攻击力/u, {conversion: {attribute: '3', ratio: 1}, optional: true}), rule('敌方易伤', 'vulnerability', pct('使敌方受到的伤害'), {optional: true})],
  '10800522': [rule('敌方易伤', 'vulnerability', pct('受到的伤害'), {optional: true}), rule('防御转攻击', 'statFlat', /防御力([\d.]+)%的攻击力/u, {conversion: {attribute: '3', ratio: 1}, optional: true})],
  '11100112': [rule('烙印易伤', 'vulnerability', pct('受到的伤害'), {requiresBroken: true})], '11100161': [rule('追击暴伤', 'critDamage', critDamage, {maxStacks: 6})],
  '11200113': [rule('破架势后暴伤', 'critDamage', critDamage, {optional: true}), rule('破架势后全队攻击', 'statPercent', pct('全队攻击力'), {optional: true})],
  '11200212': [rule('全队攻击', 'statPercent', pct('全队攻击力'))], '11200213': [rule('重击增伤', 'damage', pct('重击伤害'), {categories: ['重击']})], '11200222': [rule('主控攻击', 'statPercent', pct('主控角色攻击力'))],
  '19900101': [rule('穿透', 'penetration', pct('(?:全队)?防御穿透'), {group: '星临者:穿透'})], '19900112': [rule('穿透', 'penetration', pct('(?:全队)?防御穿透'), {group: '星临者:穿透'})],
  '19900122': [rule('全队攻击', 'statPercent', atk), rule('穿透', 'penetration', pct('(?:全队)?防御穿透'), {group: '星临者:穿透'})],
  '19900161': [rule('全属性易伤', 'elementVulnerability', pct('全属性伤害'))],
  '19900361': [rule('全队攻击', 'statPercent', pct('全队攻击力'))],
  '19900812': [rule('全队攻击', 'statPercent', pct('全队攻击力')), rule('第二段增伤', 'damage', pct('全队(?:造成的)?伤害'))],
  '19900813': [rule('法阵超限强度', 'overload', /超限强度增加([\d.]+)点/u, {optional: true}), rule('法阵超限强度', 'overloadPercent', pct('超限强度'), {optional: true})],
  '19900861': [rule('光木增伤', 'element', pct('木属性伤害'), {elements: ['光', '木'], maxStacks: 3, sharedStacks: true})],
};
for (const suffix of ['01', '12', '22', '61']) rules[`199002${suffix}`] = rules[`199001${suffix}`];
const grades = {
  '101010': {1: [rule('与君结缘增伤', 'damage', 20, {scope: 'self'})], 6: [rule('超限会心', 'overloadCrit', 15, {scope: 'self'}), rule('与君结缘超限增伤', 'overloadDamage', 30, {scope: 'self'})]},
  '101003': {1: [rule('火易伤', 'elementVulnerability', 12, {elements: ['火']})], 6: [rule('全队火增伤', 'element', 16, {elements: ['火']})]},
  '101007': {2: [rule('火地增伤', 'element', 8, {elements: ['火', '地']})], 4: [rule('火地易伤', 'elementVulnerability', 2, {elements: ['火', '地'], maxStacks: 8})], 6: [rule('全队攻击', 'statPercent', 15)]},
  '101008': {1: [rule('减防', 'defenseReduction', 20)]}, '101014': {2: [rule('超限会心', 'overloadCrit', 10)], 6: [rule('魂影减防', 'defenseReduction', 4, {maxStacks: 3})]},
  '102001': {1: [rule('风易伤', 'elementVulnerability', 8, {elements: ['风']})], 2: [rule('风增伤', 'element', 15, {elements: ['风']})]},
  '107002': {2: [rule('木风易伤', 'elementVulnerability', 15, {elements: ['木', '风']})], 6: [rule('治疗木风增伤', 'element', 4, {elements: ['木', '风'], maxStacks: 6})]},
  '107003': {6: [rule('重击增伤', 'damage', 18, {categories: ['重击']})]}, '108002': {1: [rule('智慧之灵暴伤', 'critDamage', 20)], 6: [rule('勇气之灵减防', 'defenseReduction', 20)]},
  '108003': {2: [rule('雷易伤', 'elementVulnerability', 8, {elements: ['雷']})], 4: [rule('全队超限强度', 'overload', 80)]}, '108005': {2: [rule('护盾主控增伤', 'damage', 10)]},
  '111001': {4: [rule('星决易伤', 'vulnerability', 15)], 6: [rule('对应属性易伤', 'elementVulnerability', 4, {elements: ['风', '雷'], maxStacks: 5})]},
  '112001': {6: [rule('全队暴击', 'critRate', 8), rule('全队暴伤', 'critDamage', 16)]}, '112002': {2: [rule('光易伤', 'elementVulnerability', 8, {elements: ['光']})], 4: [rule('重击增伤', 'damage', 10, {categories: ['重击']})]},
  '199001': {1: [rule('星决增伤', 'damage', 10, {scope: 'self', categories: ['星决技']})], 6: [rule('星临时刻', 'element', 15)]},
  '199003': {6: [rule('全队攻击', 'statPercent', 5, {maxStacks: 3})]}, '199008': {2: [rule('攻击转攻击', 'statFlat', 10, {conversion: {attribute: '1', ratio: 1}})], 4: [rule('光易伤', 'elementVulnerability', 12, {elements: ['光']})], 6: [rule('全队超限强度', 'overload', 100, {maxStacks: 2})]},
};
grades['199002'] = grades['199001'];
export function supportRules(heroId, skillId, description, grade) {
  const gradeSkill = skillId.startsWith('grade:'), required = Number(skillId.split(':')[1]);
  return (gradeSkill ? required <= grade && grades[heroId]?.[required] || [] : rules[skillId] || []).filter(row => grade >= (row.minGrade || 0)).flatMap(row => {
    const match = row.value instanceof RegExp ? row.value.exec(description) : null;
    if (row.value instanceof RegExp && !match) {if (row.optional) return []; fail('model_data_missing');}
    const result = {...row, value: typeof row.value === 'number' ? row.value : Number(match[1]),
      scope: row.scope || (['vulnerability', 'elementVulnerability', 'defenseReduction'].includes(row.kind) ? 'enemy' : row.conversion || row.id.startsWith('继承') || row.id.includes('主控') || ['追击暴伤', '法阵超限强度'].includes(row.id) ? 'active' : 'team'),
      maxStacks: row.maxStacks || 1, group: row.group || `${heroId}:${skillId}:${row.id}`};
    if (heroId === '101014' && skillId === '10101461' && grade >= 6) result.value = 15;
    if (heroId === '102001' && skillId === '10200122' && grade >= 6) result.value = 8;
    if (heroId === '107002' && row.id === '荆棘' && grade >= 1) result.maxStacks = 2;
    if (heroId === '107002' && skillId === '10700213' && grade >= 4) result.value = 30;
    if (heroId === '108002' && skillId === '10800261' && grade >= 6) result.value = 30;
    // Preserve the reviewed Wiki's conditional conversion behavior, including its scope.
    if (heroId === '108005' && skillId === '10800512' && grade >= 6) {result.value = 50; result.conversion = {attribute: '3', ratio: 1, black: true};}
    if (heroId === '108005' && skillId === '10800522' && grade >= 6) result.value = 30;
    if (heroId === '112002' && skillId === '11200212' && grade >= 1) result.value = 30;
    if (heroId === '112002' && skillId === '11200213' && grade >= 6) result.value = 30;
    if (['199001', '199002'].includes(heroId) && grade >= 4 && (result.kind === 'penetration' || skillId.endsWith('61'))) result.value = result.kind === 'penetration' ? 15 : 30;
    return [result];
  });
}
const soulRules = {};
const soul = (ids, kind, pattern, extra = {}) => {for (const id of ids.split(' ')) (soulRules[id] ??= []).push({kind, pattern, ...extra});};
soul('10011 10095 10146 10170 10200 10225 10238', 'statPercent', atk, {scope: 'team'}); soulRules['10200'][0].maxStacks = 2;
soul('10014', 'damage', damage, {alwaysOn: true});
for (const [id, element] of [['10018','雷'],['10021','地'],['10034','光'],['10044','火'],['10047','火'],['10050','暗'],['10056','风'],['10057','木'],['10058','地'],['10059','雷'],['10061','冰'],['10062','水'],['10121','风'],['10155','火'],['10198','火'],['10248','地']]) soul(id, 'element', elem, {element, ...['10034','10047','10050','10056','10057','10058','10059','10061','10062'].includes(id) ? {alwaysOn: true} : {}, ...id === '10018' ? {maxStacks: 20} : ['10121','10248'].includes(id) ? {maxStacks: 4} : id === '10155' ? {maxStacks: 5} : {}});
soulRules['10018'][0].scope = 'team';
soul('10032', 'statPercent', /(?:提高([\d.]+)%攻击力|攻击力提高([\d.]+)%)/u, {scope: 'active'});
soul('10037', 'overloadPercent', overload, {maxStacks: 3}); soul('10048 10220 10222', 'statPercent', atk);
soul('10055 10120', 'overload', flatOverload, {scope: 'team', optional: true}); soul('10055 10120', 'overloadPercent', overload, {scope: 'team', optional: true});
soul('10060', 'damage', damage, {categories: ['普攻']}); soul('10068', 'overloadPercent', overload, {alwaysOn: true}); soul('10069', 'overloadCrit', pct('超限会心率'), {alwaysOn: true});
soul('10070', 'critRate', crit, {alwaysOn: true}); soul('10071', 'element', elem, {element: '光', categories: ['重击'], optional: true}); soul('10071', 'critRate', pct('重击[暴爆]击率'), {categories: ['重击'], optional: true}); soul('10071', 'damage', pct('重击伤害'), {categories: ['重击'], optional: true});
soul('10074', 'critDamage', critDamage, {alwaysOn: true}); soul('10078', 'damage', damage, {categories: ['星鸣技', '星决技']});
soul('10083', 'overload', flatOverload, {scope: 'team', maxStacks: 5, optional: true}); soul('10083', 'statPercent', atk, {scope: 'team', maxStacks: 5, optional: true});
soul('10084', 'overloadPercent', overload, {maxStacks: 4}); soul('10094 10130', 'damage', damage, {categories: ['重击']}); soul('10107', 'critDamage', critDamage, {scope: 'team'});
soul('10122 10219 10239', 'overloadPercent', overload); soul('10122', 'overloadCrit', pct('超限会心率'), {maxStacks: 3}); soul('10132 10175', 'statPercent', atk, {scope: 'active'});
soul('10149', 'overloadPercent', overload, {scope: 'team'}); soul('10154', 'critRate', crit, {categories: ['普攻']}); soul('10154', 'critDamage', critDamage, {categories: ['普攻'], maxStacks: 5});
soul('10196', 'statPercent', atk, {scope: 'team', maxStacks: 9}); soul('10217', 'statPercent', pct('防御力')); soul('10218', 'statPercent', atk, {maxStacks: 5}); soul('10221', 'damage', damage);
soul('10237', 'damage', damage, {maxStacks: 3}); soul('10240', 'statPercent', atk, {scope: 'team', optional: true}); soul('10240', 'damage', damage, {scope: 'team', optional: true});
soul('10241', 'overloadCrit', pct('超限会心率'), {scope: 'team', maxStacks: 5}); soul('10252', 'statPercent', atk, {scope: 'team'}); soul('10252', 'damage', pct('全队伤害'), {scope: 'team'}); soul('10255', 'critRate', crit, {scope: 'team'});
export function soulEffects(model, heroId, config) {
  const soul = model.souls.find(row => row.id === config.soul.id), profession = model.heroes[heroId]?.profession;
  if (!soul || !['0', profession].includes(soul.profession)) return [];
  const chosen = new Map(); for (const row of soul.grades.filter(row => row.grade <= config.soul.grade).sort((a, b) => a.grade - b.grade)) chosen.set(row.slot, row);
  const effects = [], source = `soul:${heroId}:${soul.id}:${config.soul.grade}`;
  for (const row of chosen.values()) {
    const entry = model.entries[row.id]?.find(item => item.level === row.level); if (!entry) continue;
    (soulRules[soul.id] || []).forEach((rule, index) => {
      const match = rule.pattern.exec(entry.description); if (!match) {if (rule.optional) return; fail('model_data_missing');}
      const basis = soul.id === '10217' ? 'DEF' : 'ATK';
      effects.push({id: `soul-effect:${heroId}:${soul.id}:${index}`, name: soul.name, source, scope: rule.scope || 'self', owner: heroId, kind: rule.kind,
        value: Number(match[1] ?? match[2]), basis, description: entry.description, stacks: 1, maxStacks: rule.maxStacks || 1, group: `soul:${soul.id}:${index}`, series: `soul:${soul.id}`, seriesName: soul.name,
        alwaysOn: rule.alwaysOn, element: rule.element, categories: rule.categories, aliases: [`auto:soul:${heroId}:${soul.id}:${rule.kind}:${basis}:${rule.element || 'all'}`]});
    });
  }
  return dedupeBuffs(effects);
}
function nativeEffects(model, entry, heroId, source, series) {
  return Object.entries(entry.attributes).filter(([, value]) => value !== 0).map(([id, value]) => ({id: `${series}:native:${id}`, name: entry.name, series, seriesName: entry.name, source, group: `${series}:native:${id}`, kind: 'native', basis: id,
    value: model.attributes.find(row => row.id === id)?.ratio ? value / 100 : value, stacks: 1, maxStacks: 1, scope: 'self', owner: heroId, description: entry.description, nativeAttributes: {[id]: value}}));
}
function equipmentEffects(model, panel) {
  const result = [];
  for (const entry of panel.skills.filter(row => row.source === '普通装备技能' && row.active !== false)) {
    const series = `equipment:${panel.heroId}:skill:${entry.id}`, source = `${series}:${entry.level}`, group = `${series}:stacks`, max = Number(/(?:至多|最多)?(?:可)?叠加([0-9]+)层/u.exec(entry.description)?.[1] || 1);
    result.push(...nativeEffects(model, entry, panel.heroId, source, series));
    const value = pattern => Number(pattern.exec(entry.description)?.[1] || 0), effect = (kind, value, extra = {}) => ({id: `${series}:${kind}`, name: entry.name, source, series, seriesName: entry.name, group, kind, value, basis: 'ATK', scope: 'self', owner: panel.heroId, stacks: max, maxStacks: max, ...extra});
    if (entry.id === '1007' && value(pct('超限会心率'))) result.push(effect('overloadCrit', value(pct('超限会心率')), {series: series + ':after-overload', defaultOff: true, activation: {event: 'afterOverload', seconds: 15}}));
    if (['1014', '1015'].includes(entry.id)) result.push(effect('damage', value(damage), {categories: entry.id === '1014' ? ['普攻', '重击'] : ['星鸣技', '星决技']}));
    if (['1020', '1025'].includes(entry.id)) result.push(effect('statPercent', value(atk)));
    if (entry.id === '1022') result.push(effect('critRate', value(crit)), effect('critDamage', value(critDamage)));
    if (['1023', '1024'].includes(entry.id)) result.push(effect('overload', value(flatOverload)), effect('overloadCrit', value(pct('超限会心率')), entry.id === '1024' ? {group: series + ':full', stacks: 1, maxStacks: 1, fullStackGroup: group, fullStackThreshold: max} : {}));
    if (entry.id === '1025') result.push(effect('critDamage', value(critDamage)));
  }
  return result;
}
function setEffects(model, panel) {
  const result = [];
  for (const set of panel.sets) for (const entry of set.effects.filter(row => row.active)) {
    const source = `set:${panel.heroId}:${set.id}:${entry.pieces}`, series = entry.pieces === 4 && ['12','11','14','15','16'].includes(set.id) ? `set:${set.id}:${entry.pieces}` : source, group = `set-effect:${entry.id}`;
    const effect = (kind, value, extra = {}) => ({id: `${source}:${kind}:${extra.basis || 'ATK'}`, name: set.name, series, seriesName: set.name, source, group: `${group}:${kind}:${extra.basis || 'ATK'}`, kind, value, basis: 'ATK', stacks: 1, maxStacks: 1, scope: 'self', owner: panel.heroId, ...extra});
    const native = nativeEffects(model, {...entry, name: set.name}, panel.heroId, source, series);
    if (entry.pieces === 2) {result.push(...native); continue;}
    switch (set.id) {
      case '7': {const m = /超限伤害提高([0-9.]+)%，持续([0-9.]+)秒.*叠加(\d+)层/u.exec(entry.description); if (m) result.push(effect('overloadDamage', Number(m[1]), {stacks: Number(m[3]), maxStacks: Number(m[3]), activation: {event: 'consumeMark', seconds: Number(m[2])}})); break;}
      case '10': result.push(effect('statPercent', 12), effect('statPercent', 8, {id: source + ':broken', group: group + ':broken', requiresBroken: true})); break;
      case '13': result.push(effect('native', 5, {stacks: 10, maxStacks: 10, nativeAttributes: {'230': 5}})); break;
      case '12': result.push(effect('overloadDamage', 18, {scope: 'team'})); break;
      case '11': result.push(effect('element', 14, {scope: 'team'})); break;
      case '8': {
        const overload = /超限强度(?:提高|增加)([0-9.]+)([%点])，持续([0-9.]+)秒/u.exec(entry.description), pen = /防御穿透(?:效果)?提高([0-9.]+)%，持续([0-9.]+)秒/u.exec(entry.description);
        if (overload) result.push(effect(overload[2] === '%' ? 'overloadPercent' : 'overload', Number(overload[1]), {activation: {event: 'enter', seconds: Number(overload[3])}}));
        if (pen) result.push(effect('penetration', Number(pen[1]), {series: series + ':penetration', activation: {event: 'afterOverload', seconds: Number(pen[2])}})); break;
      }
      case '9': result.push(effect('critDamage', 3.5, {stacks: 10, maxStacks: 10})); break;
      case '14': result.push(effect('native', 30, {scope: 'enemy', nativeAttributes: {}})); break;
      case '15': result.push(effect('statPercent', 12, {scope: 'active'})); break;
      case '16': result.push(effect('native', 20, {scope: 'team', nativeAttributes: {'105': 2000}})); break;
      default: result.push(...native);
    }
  }
  return result;
}
function autoEffects(source, title, description, primary) {
  const rows = [];
  for (const sentence of description.split(/[。\n]/u).filter(Boolean)) {
    if (!primary && !/全队|队伍|所有角色|敌方|敌人|目标|友方/u.test(sentence)) continue;
    const categoryMatches = [...sentence.matchAll(/((?:(?:普攻|重击|星鸣技|星决技|星携技|跃击)(?:、|与|和|及|／|\/)?)+)(?:所?造成的?|的)?(?:([火风地木冰水雷光暗])属性)?伤害(?:增幅)?(?:提高|提升|增加)([0-9]+(?:\.[0-9]+)?)%/gu)];
    for (const m of categoryMatches) rows.push({kind: m[2] ? 'element' : 'damage', value: Number(m[3]), basis: 'ATK', element: m[2], categories: [...new Set(m[1].match(/普攻|重击|星鸣技|星决技|星携技|跃击/gu) || [])], description: sentence});
    const element = /([火风地木冰水雷光暗])属性伤害(?:提高|提升|增加)([0-9]+(?:\.[0-9]+)?)%/u.exec(sentence);
    if (element && !categoryMatches.some(row => row[2] === element[1])) rows.push({kind: 'element', value: Number(element[2]), basis: 'ATK', element: element[1], description: sentence});
    for (const [phrase, kind, basis] of [['攻击力','statPercent','ATK'],['防御力','statPercent','DEF'],['生命上限','statPercent','MAXHP'],['暴击率','critRate','ATK'],['暴击伤害','critDamage','ATK'],['防御穿透','penetration','ATK'],['超限强度','overloadPercent','ATK'],['超限会心率','overloadCrit','ATK'],['伤害增幅','damage','ATK'],['造成的伤害','damage','ATK']]) {
      const match = pct(phrase).exec(sentence); if (!match || phrase === '伤害增幅' && /属性伤害增幅/u.test(sentence) || rows.some(row => row.description === sentence && row.kind === kind && row.basis === basis)) continue;
      rows.push({kind, value: Number(match[1]), basis, description: sentence});
    }
  }
  return rows.map(row => {
    const prefix = source.startsWith('hero:') || source.startsWith('soul:') ? source.split(':').slice(0, 3).join(':') : source;
    const id = `auto:${prefix}:${row.kind}:${row.basis}:${row.element || 'all'}`;
    return {...row, id, group: id, source, name: title, owner: source.split(':')[1], maxStacks: Number(/(?:至多|最多)?(?:可)?叠加([0-9]+)层/u.exec(row.description)?.[1] || 1), series: `auto-series:${source.split(':').slice(0,3).join(':')}`,
      scope: /全队|队伍|所有角色|友方全体/u.test(row.description) ? 'team' : /切换主控角色时[可]*继承/u.test(row.description) ? 'active' : 'self', stacks: 1};
  });
}
export function battleEffects(model, members) {
  const sources = [], support = [], soul = [], other = [], generic = [];
  members.forEach(({detail, panel, skillLevels = {}, effectStacks = {}, setId, secondSetId, setPieces = 4}, index) => {
    const levels = effectiveSkillLevels(detail, panel.config, skillLevels, index === 0);
    const total = Object.fromEntries(panel.rows.map(row => [row.id, row.total])), black = Object.fromEntries(panel.rows.map(row => [row.id, row.black]));
    const addSupport = (skillId, description, source, title) => {
      sources.push(source); const rules = supportRules(detail.id, skillId, description, panel.config.grade);
      for (const row of rules) for (const element of row.elements?.length ? row.elements : [undefined]) {
        const group = `${row.group}:${(row.sharedStacks ? row.elements?.[0] : element) || 'all'}`;
        support.push({id: `support:${detail.id}:${skillId}:${row.id}:${element || 'all'}`, name: row.id, source, series: `support-series:${row.group}`, seriesName: row.group?.split(':').at(-1) || row.id,
          kind: row.kind, scope: row.scope, owner: detail.id, origins: [title], value: row.conversion ? ((row.conversion.black ? black : total)[row.conversion.attribute] || 0) * row.value / 100 : row.value,
          basis: 'ATK', description, stacks: effectStacks[group] ?? row.defaultStacks ?? 1, maxStacks: row.maxStacks, group, element, categories: row.categories, requiresBroken: row.requiresBroken});
      }
      if (!rules.length && index === 0) generic.push(...autoEffects(source, title, description, true));
    };
    for (const skill of detail.skills) {const level = skill.levels.find(row => row.level === levels[skill.id]) || skill.levels[0]; addSupport(skill.id, level.description, `hero:${detail.id}:${skill.id}:${level.level}:${panel.config.grade}`, skill.title || skill.name);}
    for (const grade of model.heroes[detail.id].grades) {
      const source = `grade:${detail.id}:${grade.grade}`; if (grade.grade > panel.config.grade) continue;
      const staticText = new Set(model.attributes.flatMap(row => grade.attributes[row.id] ? [`${row.name}提高${row.ratio ? grade.attributes[row.id] / 100 : grade.attributes[row.id]}${row.ratio ? '%' : '点'}`] : []));
      addSupport(`grade:${grade.grade}`, grade.description.split(/[。\n]/u).filter(row => !staticText.has(row.trim())).join('。'), source, `定弦${grade.grade}`);
    }
    const soulRows = soulEffects(model, detail.id, panel.config).map(row => ({...row, stacks: effectStacks[row.group] ?? row.stacks})); soul.push(...soulRows); sources.push(...soulRows.flatMap(row => row.sources || [row.source]));
    if (index === 0) other.push(...equipmentEffects(model, panel), ...setEffects(model, panel));
    else {
      const sets = [...new Map(model.equipment.filter(row => row.set).map(row => [row.set.id, row.set])).values()];
      const selected = [...new Set([setId, ...(setPieces === 2 ? [secondSetId] : [])].filter(Boolean))].map(id => {
        const set = sets.find(row => row.id === id); if (!set) fail('unknown_set');
        return {...set, count: setPieces, effects: set.effects.map(effect => ({...effect, active: effect.pieces <= setPieces}))};
      });
      other.push(...setEffects(model, {...panel, sets: selected}));
    }
  });
  // Keep per-carrier groups before strongest-wins deduplication for input validation.
  const stackGroups = members.map(member => ({heroId: member.detail.id, groups: [...new Set([...other, ...generic, ...support, ...soul]
    .filter(row => row.owner === member.detail.id).flatMap(row => [row.group, row.fullStackGroup].filter(Boolean)))]}));
  const buffs = [...other, ...generic, ...dedupeBuffs(support), ...dedupeBuffs(soul)].map(row => {
    const member = members.find(member => member.detail.id === row.owner), stacks = member?.effectStacks?.[row.group] ?? row.stacks;
    return {...row, stacks: row.fullStackGroup ? member?.effectStacks?.[row.group] ?? Number(Math.min(member?.effectStacks?.[row.fullStackGroup] ?? row.fullStackThreshold, row.fullStackThreshold) === row.fullStackThreshold) : stacks};
  });
  sources.push(...buffs.flatMap(row => row.sources || [row.source]));
  return {buffs, stackGroups, sources: [...new Set(sources)], series: [...new Map(buffs.map(row => [row.series || row.group || row.id, {id: row.series || row.group || row.id, name: row.seriesName || row.name, defaultOff: Boolean(row.defaultOff)}])).values()],
    notice: '条件增益是Wiki假设模型，不证明战斗中已触发。按效果目录明确启停与层数；全部启用会包含互斥条件的乐观试算。'};
}
export function damagePanel(panel) {
  const raw = {...panel.raw};
  for (const skill of panel.skills) if (skill.active !== false && (skill.source === '普通装备技能' || skill.source?.startsWith('套装 · '))) for (const [id, value] of Object.entries(skill.attributes)) raw[id] = (raw[id] || 0) - value;
  return {raw, level: panel.level, heroId: panel.heroId, grade: panel.config.grade};
}
