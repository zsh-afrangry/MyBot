// The same small, discoverable schemas drive validation. Unknown keys fail at every level.
import {ELEMENTS} from './damage.js';
import {fail, identifier, integer, number, object} from './policy.js';
const n = (min = 0, max = 1e9, extra = {}) => ({type: 'number', min, max, ...extra});
const i = (min = 0, max = 100, extra = {}) => ({type: 'integer', min, max, ...extra});
const s = (extra = {}) => ({type: 'string', maxLength: 160, ...extra});
const id = {type: 'id'}, b = {type: 'boolean'}, e = (...values) => ({type: 'enum', values});
const a = (items, max = 100, extra = {}) => ({type: 'array', items, max, ...extra});
const o = (properties, required = [], extra = {}) => ({type: 'object', properties, required, ...extra});
const map = (values, max = 200) => ({type: 'record', values, max});
const nullable = schema => ({...schema, nullable: true});
export const HERO_CONFIG = o({level: i(1), rank: i(1, 20), runeSlots: a(i(1, 20), 20), favorability: i(1, 10), grade: i(0, 6),
  soul: o({id: s(), rank: i(1, 20), level: i(1), grade: i(0, 6)}, ['id']),
  equipment: a(o({id: s(), level: i(0), star: i(1, 20), quality: i(1, 20)}, ['id']), 5, {min: 5}),
});
const bonus = o({id, value: n(-1e6, 1e6), isRatio: b}, ['id', 'value', 'isRatio']);
const PET_CONFIG = o({mode: e('battle', 'arena'), level: i(1), potentials: map(i(1, 9), 6), factorIds: a(id, 8), pulseCount: i(0, 100), favorabilityLevel: i(1, 10), inheritanceEnabled: b,
  holder: o({attack: n(), defense: n(), hp: n()}), catalogBonuses: a(bonus, 100), surveyBonuses: a(bonus, 100)});
const RANCH_CONFIG = o({slotMode: e('manual', 'home'), slots: i(0), homeLevel: i(1), caretakerId: id, working: b, score: i(1), talentId: id, technologyIds: a(id),
  hoursPerDay: n(0, 24), mode: e('auto', 'manual'), minBatchMinutes: n(1, 1440), configuration: a(o({id, count: i(1)}, ['id', 'count'])), replacements: map(id)});
const COLLECTION_CONFIG = o({facilities: map(o({workerId: id, working: b, enabled: b, score: i(1), talentId: id, technologyIds: a(id), worldIds: a(id), hoursPerDay: n(0, 24)})), assignments: map(id)});
const TARGET = o({module: e('hero', 'pet', 'equipment', 'soulessence', 'home'), id, currentLevel: i(0), level: i(0), currentExp: n(0, 1e12), currentRank: i(1, 20), rank: i(1, 20),
  currentRunes: a(i(1, 20), 20), runes: a(i(1, 20), 20), currentStar: i(0, 20), star: i(0, 20), hasBase: b, currentPulse: i(0), pulse: i(0), evolve: b, count: i(1, 100000),
  choices: map(id), potentials: map(i(1, 9), 6), currentPotentials: map(i(1, 9), 6)}, ['module', 'id']);
const BUDGET_CONFIG = o({playerLevel: i(1), maxDifficulty: i(1, 10), currentStamina: n(), staminaPotions: i(0, 1e6), dailyPurchases: i(0), extraDailyStamina: n(), staminaSources: a(id),
  yieldOverrides: map(map(n())), periodOverrides: map(o({quantity: n(), hours: n(0, 1e9), units: i(1, 100000), availableNow: n()})),
  craftBlueprints: map(b), craftMaterialChoices: map(map(id)), ranch: RANCH_CONFIG, homeCollection: COLLECTION_CONFIG});
const SKILL_SELECTION = o({skillId: id, presetId: s(), bonded: b, stageCount: i(1, 10), stageRatios: map(n(0, 1e7), 10)});
const marks = map(i(0, 5), 9);
const MANUAL_ACTION = o({name: s(), basis: e('ATK', 'DEF', 'MAXHP'), type: e('normal', 'overload', 'true'), ratio: n(0, 1e7), hits: i(0, 10000),
  element: e('无', ...ELEMENTS), category: e('普攻', '重击', '星鸣技', '跃击', '星决技', '其他'), canCrit: b, elementCalFactor: n(-1e6, 1e6)}, ['basis', 'type', 'ratio', 'hits', 'element', 'category']);
const ACTION = o({skillId: id, presetId: s(), bonded: b, stageCount: i(1, 10), stageRatios: map(n(0, 1e7), 10), manual: MANUAL_ACTION,
  broken: b, part: n(0, 10000), advantage: i(-1, 1), pursuitStacks: i(0, 6), delaySeconds: n(0, 1e6), marksBefore: marks, markGains: marks,
  consumeOptions: a(o({element: e(...ELEMENTS), max: i(1, 5), choice: s(), perMarkHit: b}, ['element', 'max']), 9)});
const operation = (purpose, input, output, sources, limits) => ({purpose, input, output, sources, limits});
export const OPERATIONS = {
  reset: operation('国服每日／每周／每月重置日历', o({at: s(), period: e('daily', 'weekly', 'monthly'), firstMonthSkip: b}, ['at']),
    'nextResetAt/cycleKey为UTC ISO时间；timezone=Asia/Shanghai；secondsUntilReset为秒；firstMonthSkip/firstMonthSkipStatus列明实际开关', ['reset-calendar'], 'at必填带时区ISO时刻；默认daily。firstMonthSkip=true开启“跳过首月重置”，false关闭此功能，默认false；不是“是否执行首月重置”。只计算日历，不读取购买次数。'),
  hero_stats: operation('角色配装面板、黑绿字、词条与套装', o({heroId: id, config: HERO_CONFIG}, ['heroId']),
    'rows属性原始单位（ratio属性100=1%）；raw、skills、sets、config与warnings', ['hero-loadout', 'hero详情/numeric'], '默认Lv1/临阶1/定弦0/无装备；临阶最低等级不满足返回显式试算警告。'),
  equipment_stats: operation('单件装备等级／品质／职业匹配面板', o({equipmentId: id, level: i(0), quality: i(1, 20), profession: s()}, ['equipmentId']), 'main[]原始属性值', ['hero-loadout'], '默认等级0、品质1、无职业匹配。星级技能在hero_stats计算。'),
  pet_stats: operation('奇波战斗／竞技场面板、资质与牵绊继承', o({petId: id, petGuid: id, config: PET_CONFIG}, ['petId']), 'attributes、qualification、crown、inherited、config', ['pet-attribute-model', 'pet详情'], '默认战斗Lv1、潜能3、无因子／源脉／继承；竞技场仅本地预览；因子最多8个且不重复（同版面板8槽，非完整遗传合法性判定）。useAccount=true 时可用 petGuid 选择个体。'),
  enemy_stats: operation('敌人等级、预设与多人修正', o({enemyId: id, level: i(1, 110), presetId: s(), players: i(1, 3)}, ['enemyId']), 'attack/defense/hp/weaknessPoint、correctionRaw', ['enemy详情/enemyStats'], '默认Lv1、单人、无预设；等级不得超过该敌人的maxLevel，只使用该详情presets中已联接的完整预设ID（含冒号）。'),
  break: operation('破韧扣槽与剩余槽预览', o({breakPercent: n(0, 1e6), breakValue: n(), tagBonusPercent: n(-100, 1e6), targetWeaknessPercent: n(0, 1e6), targetElementWeaknessPercent: n(0, 1e6), suppressionEnabled: b,
    levelDeficit: i(0, 110), minClamp: n(-1), maxClamp: n(-1), currentRemainingStance: nullable(n())}), 'rawDeduction、estimatedDeduction、remainingStancePreview', ['break-rules'], '百分数为100=100%；默认0基础、目标倍率100%、无压制、无夹取；按同版round-to-even，服务器剩余槽为准。'),
  counter: operation('专属反制扣槽估算', o({heroId: id, tier: e('standard', 'specialized'), maxStance: n(), absorptionMultiplier: n(0, 1e6)}), 'ratioRaw、estimatedDeduction、normalLevelSuppressionApplied=false', ['break-rules'], '默认standard档及模型referenceMaxStance；有heroId按该角色已核档位，未知角色拒绝。'),
  capture: operation('星结概率、期望次数、95%次数和保底', o({targetId: id, profileId: id, level: i(1), hp: n(0, 100), world: i(1, 4), force: i(1, 10000), cake: b,
    surveyLevel: i(1, 10), cardIds: a(id, 10), attempts: a(i(1, 10000), 100)}, ['targetId', 'profileId', 'level', 'hp', 'world', 'force']), 'results[].base.percent为实际首投概率0–100%，回答用此值保留两位小数；firstPanel仅为Wiki面板按分段精度舍入的显示值，不是同精度概率，不能拿它补零代替base.percent；attempts[].probability为实际单次概率0–1、panel也仅是舍入显示；expected/p95/guarantee是次数', ['capture'], '从资源查真实target/profile；cardIds用cards[].id的精确字符串形式（来源数字1传"1"），不是itemId，不接受空列表或重复ID，输出按来源顺序且保留来源ID类型。默认无糕点、图志1、所有卡；实例血量门槛未满足blocked。未经实测的作用顺序不补入。'),
  connection_force: operation('等级与已解锁天赋的连结力', o({level: i(1), talentIds: a(id, 100)}, ['level']), 'initial/levelGain/talentGain/total', ['capture'], '默认无天赋；未达解锁级的天赋不计入。'),
  training: operation('固定同档陪练的潜能训练概率与材料预算', o({forms: a(o({petId: id, axisIndex: i(0, 5), current: a(nullable(i(1, 9)), 6, {min: 6}), donor: a(nullable(i(1, 9)), 6, {min: 6}),
    goal: a(nullable(i(1, 9)), 6, {min: 6}), finite: b, donorCount: nullable(i(0, 999))}, ['petId', 'axisIndex', 'current', 'donor', 'goal']), 100, {min: 1})}, ['forms']),
    'rows单步分布／exact分数／plan；summary汇总', ['training'], '6维顺序从资源dimensions取得；档位1–9、未知null；finite默认false，true需donorCount。达到目标与陪练耗尽是不同终点。'),
  production: operation('家园工种效率、产出与孵化时间', o({profileId: id, score: i(1), talentIds: a(id), technologyIds: a(id), worldBuildingIds: a(id), conditions: map(s(), 30), playerLevel: i(1), baseSeconds: nullable(n()), working: b}, ['profileId']),
    'combined/timeRatio/efficiency（比值非百分数）、孵化finalSeconds（output根字段）、active/ignored/locked', ['pet-production'], '默认评分1、玩家100、working=true、无增益，2024/2023/1021条件默认字符串1；working=false仅孵化可用。baseSeconds仅非孵化工种可用；hatching固定取来源hatching.baseSeconds，必须省略baseSeconds或传null，传任何数字（即使等于来源）均拒绝。条件用原始键值；孵化最短时间和float32保留。'),
  progression: operation('多对象养成成本合并、显式库存扣减及刷取／制作／周期／牧场／采集排程', o({targets: a(TARGET, 100, {min: 1}), inventory: map(n(0, 1e12), 1000), choices: map(s(), 1000), config: BUDGET_CONFIG}, ['targets']),
    'targets[].input/costs/warnings、costs合计、budget.rows/farms/crafts/periods/unresolved/estimatedSeconds', ['progression-planner'], '省略目标字段使用该对象Wiki默认目标，须读input核对；inventory是本次假设。数量原生材料单位，时间秒；周期／随机期望不是保证集齐。'),
  ranch: operation('联合产物牧场排程与同率替换候选', o({needs: map(n(0, 1e9), 100), config: RANCH_CONFIG, playerLevel: i(1)}, ['needs']),
    'phases、rows、produced、unresolved、seconds、optimization', ['progression-planner'], 'needs键kind:id；默认家园1、24小时，无照料员；线性求解只保证候选连续工量模型，实际整数栏位排程不承诺全局最优。'),
  collection: operation('家园设施采集联合需求与集齐时间', o({needs: map(n(0, 1e9), 100), config: COLLECTION_CONFIG, playerLevel: i(1)}, ['needs']),
    'facilities、plans、rows、unresolved、produced、seconds', ['progression-planner'], 'needs键kind:id；设施/工种/解锁/世界建筑用当前资源真实ID；无合格工人不产出。'),
  skills: operation('角色有效技能等级、原生／正文预设、普攻分段和印记行为', o({heroId: id, config: HERO_CONFIG, skillLevels: map(i(1, 100), 20), selection: SKILL_SELECTION}, ['heroId']),
    'effectiveLevels、presets[].id/usable/components/action/notes', ['hero详情', 'grade-rules'], 'config默认hero_stats；基础技能默认1，先加已开星赐等级再封顶；usable=false不能计算。需要presetId时先获取此目录，不猜预设ID。'),
  battle: operation('完整队伍增益目录、行动序列、印记及时序伤害／收益比较', o({members: a(o({heroId: id, config: HERO_CONFIG, skillLevels: map(i(1, 100), 20), effectStacks: map(n(0, 100), 200),
    setId: id, secondSetId: id, setPieces: e(2, 4)}, ['heroId']), 4, {min: 1}), actions: a(ACTION, 100), enabledSeries: a(s(), 300), disabledSeries: a(s(), 300), initialMarks: marks,
    target: o({enemyId: id, defense: n(), level: i(1, 110), elementResistance: n(-100, 1e6), resistance: n(-100, 1e6), suppression: b, pursuitStacks: i(0, 6), allowTemplateFallback: b}), impacts: b}, ['members']),
    'panels、memberSkillLevels[].base/effective/defaultedSkills、effects.buffs/series、enabledSeries、sequence.rows/totals/seriesImpacts；伤害汇总用sequence.totals，parts[].unrounded只用于舍入诊断', ['hero-loadout', 'hero详情', 'grade-rules', 'damage-rules'],
    '主输出members[0]，其余为辅助且无普通装备，用setId/setPieces选择辅助套装。主输出基础技能默认1并加已开星赐等级；辅助省略skillLevels的技能取资料最高级，不叠加星赐，低练度须显式指定。actions省略只发现效果目录。行动二选一：skillId+presetId或manual，后者为显式试算。默认目标防御500/Lv60/抗性0/无压制，默认启用非defaultOff效果（乐观条件）；正式比较建议明确enabledSeries。百分数100=100%，印记0–5，伤害仅盾前参考。'),
};
export function validateShape(schema, value, path = '') {
  if (value === null && schema.nullable) return value;
  const invalid = () => fail('invalid_input', {path});
  if (schema.type === 'object') {
    if (!object(value) || Object.keys(value).some(key => !Object.hasOwn(schema.properties, key)) || schema.required.some(key => !Object.hasOwn(value, key))) invalid();
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, validateShape(schema.properties[key], child, path + '/' + key)]));
  }
  if (schema.type === 'record') {
    if (!object(value) || Object.keys(value).length > schema.max || Object.keys(value).some(key => key.length > 200)) invalid();
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, validateShape(schema.values, child, path + '/' + key)]));
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < (schema.min ?? 0) || value.length > schema.max) invalid();
    return value.map((child, index) => validateShape(schema.items, child, path + '/' + index));
  }
  if (schema.type === 'id') return identifier(value);
  if (schema.type === 'integer') return integer(value, schema.min, schema.max);
  if (schema.type === 'number') return number(value, schema.min, schema.max);
  if (schema.type === 'string' && typeof value === 'string' && value.length <= schema.maxLength) return value;
  if (schema.type === 'boolean' && typeof value === 'boolean' || schema.type === 'enum' && schema.values.includes(value)) return value;
  invalid();
}
