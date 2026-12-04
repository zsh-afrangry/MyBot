// Public-resource and capability inventory. Never treat a website as executable policy.
export const ORIGIN = 'https://promilia.wiki';
export const MODEL_VERSION = 'promilia-3217420-v2';
export const CONTENT_SCHEMA = 'azpr-content/2';
export const SEARCH_SCHEMA = 'azpr-search/3';
export const MODULES = Object.freeze(Object.fromEntries([
  ['hero', '角色', ['numeric', 'skills', 'favorability', 'heroProfile', 'recommendations']],
  ['pet', '奇波', ['numeric', 'petSkills', 'petProgress', 'petFactors', 'petEcology', 'petAcquisition', 'petAttributeModel']],
  ['equipment', '装备', ['numeric', 'growthSources']],
  ['soulessence', '灵子', ['numeric', 'skills', 'soulStory']],
  ['items', '物品', ['itemProperties', 'growthSources', 'materialUsage']],
  ['vehicle', '载具', ['vehicleAcquisition', 'relations']],
  ['food', '料理', ['itemProperties', 'exchangeUsage', 'growthSources', 'materialUsage']],
  ['achievement', '成就', ['attributes', 'body']],
  ['home', '家园', ['level', 'attributes', 'body']],
  ['reading', '阅读物', ['chapters', 'readingAcquisition', 'readingProfile']],
  ['dungeon', '副本', ['rewards', 'dungeonCombat']],
  ['abyss', '日渡尘影', ['abyssStages', 'abyssConditions', 'starRewards', 'dungeonCombat']],
  ['kiboduel', '奇波对决', ['duelOpponent', 'attributes']],
  ['guide', '教程', ['body', 'attributes']],
  ['task', '剧情与任务', ['steps', 'storyNodes', 'taskFlow', 'rewards']],
  ['enemy', '敌人', ['enemyStats', 'namedSkills', 'relations']],
].map(([id, title, sections]) => [id, {id, title, sections, schemaVersion: CONTENT_SCHEMA}])));
export const RESOURCES = Object.freeze({
  'hero-loadout': {path: '/content/v2/hero-loadout.json.gz', schema: 'azpr-hero-loadout/1', purpose: '角色、装备、灵子与词条的面板模型'},
  'pet-attribute-model': {path: '/content/v2/pet-attribute-model.json.gz', schema: 'azpr-pet-attribute-model/1', purpose: '奇波属性、因子、潜能和竞技场本地预览模型'},
  'progression-planner': {path: '/content/v2/progression-planner-v2.json.gz', schema: 'azpr-progression-planner/2', purpose: '养成目标、材料、来源、体力、牧场和家园采集'},
  'pet-production': {path: '/content/v2/pet-production.json.gz', schema: 'azpr-pet-production/1', purpose: '家园工种、效率、天赋、科技和孵化'},
  'pet-factor-pools': {path: '/content/v2/pet-factor-pools.json.gz', schema: 'azpr-pet-factors/1', purpose: '奇波因子候选及配置权重（非官方实测概率）'},
  'material-usage': {path: '/content/v2/material-usage-index.json.gz', schema: 'azpr-material-usage/1', purpose: '材料反向用途索引'},
  capture: {page: '/capture', prop: 'data', purpose: '星结目标、实例、卡片、衰减与连结力'},
  training: {page: '/pet/training', prop: 'index', schema: 'azpr-pet-training/2', purpose: '固定同档陪练的有界训练配置'},
  videos: {page: '/videos', prop: 'items', purpose: '视频库元数据、分类标签与关联资料页（支持按文本定位剧情/教程视频）'},
  'damage-rules': {path: '/_next/static/chunks/app/damage/page-9d6244befe002282.js', format: 'literal',
    sha256: 'fd1b0ded3cc15e00a6e42c729d98d0d52f037f8019c765c3c5a59278e1992d88', keys: ['vu', 'YH', 'To'], purpose: '已审版本的伤害常量与敌人架势证据（仅提取静态JSON，不执行脚本）'},
  'grade-rules': {path: '/_next/static/chunks/app/damage/page-9d6244befe002282.js', format: 'literal',
    sha256: 'fd1b0ded3cc15e00a6e42c729d98d0d52f037f8019c765c3c5a59278e1992d88', keys: ['gb', 'HQ'], purpose: '技能定弦倍率覆盖与待核状态'},
  'break-rules': {path: '/_next/static/chunks/app/%5Bmodule%5D/%5Bid%5D/page-7e7a0bc4a7377353.js', format: 'literal',
    sha256: '80b83da4decf3fec2143796ea83a9db41a907ff6689d9eeb5634ef03d2beaecf', keys: ['SQ', 'fz', 'S$', 'xM'], purpose: '破韧、专属反制及等级压制的已审静态常量'},
  'reset-calendar': {path: '/_next/static/chunks/app/%5Bmodule%5D/%5Bid%5D/page-7e7a0bc4a7377353.js', format: 'literal',
    sha256: '80b83da4decf3fec2143796ea83a9db41a907ff6689d9eeb5634ef03d2beaecf', keys: ['Tl', 'sg', 'ej', 'oI', 'a7'], purpose: '每日／每周／每月重置、限购和首月跳过规则'},
  'capture-reference': {path: '/_next/static/chunks/app/capture/page-5107c8e909301ace.js', format: 'literal',
    sha256: '7fba7e73a79da54a207d6491086f9ac0918efa13aedb32c6661583ca9f1c053c', keys: ['ig', 'Rh', 'T4', 'zH'], purpose: '星结原始配置与默认模拟未核作用顺序'},
});
export const PAGES = Object.freeze({site: '/', events: '/events', market: '/market', changelog: '/changelog'});
export const DEFERRED = Object.freeze(['配装导出文件', '地图与点位']);
export const ACTIONS = Object.freeze(['discover', 'schema', 'search', 'read', 'calculate', 'result', 'plan_list', 'plan_get', 'plan_save', 'plan_compare',
  'account_import_preview', 'account_import', 'account_summary', 'account_query', 'account_export', 'account_clear', 'media_list', 'media_send']);

export function publicMediaPath(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const relative = value.startsWith(ORIGIN + '/') ? value.slice(ORIGIN.length) : value;
  if (!/^\/(?:media\/|api\/(?:media|video)\/v1\/).+/u.test(relative) || /[?#\\\s\p{Cc}]/u.test(relative)) return null;
  try {
    if (relative.slice(1).split('/').some(segment => {
      const decoded = decodeURIComponent(segment);
      return !decoded || decoded === '.' || decoded === '..' || /[/\\%\p{Cc}]/u.test(decoded);
    })) return null;
    return new URL(ORIGIN + relative).pathname;
  } catch {return null;}
}
export class PromiliaError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}
export const fail = (code, detail) => { throw new PromiliaError(code, detail); };
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const normalize = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('zh-CN').replace(/[\s·・•]/gu, '');
export function validateJSON(value, {maxBytes = 65536, maxNodes = 12000} = {}) {
  let nodes = 0;
  const visit = (row, depth) => {
    if (++nodes > maxNodes || depth > 24) fail('input_too_large');
    if (typeof row === 'number' && !Number.isFinite(row)) fail('invalid_input');
    if (row === undefined || ['function', 'bigint', 'symbol'].includes(typeof row)) fail('invalid_input');
    if (row && typeof row === 'object') {
      if (!Array.isArray(row) && ![Object.prototype, null].includes(Object.getPrototypeOf(row))) fail('invalid_input');
      for (const [key, child] of Object.entries(row)) {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) fail('invalid_input');
        visit(child, depth + 1);
      }
    }
  };
  visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) fail('input_too_large');
  return value;
}
export function keysOnly(value, keys, required = []) {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key)) || required.some(key => !Object.hasOwn(value, key))) fail('invalid_input');
}
export function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('invalid_input');
  return value;
}
export function number(value, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) fail('invalid_input');
  return value;
}
export function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u.test(value)) fail('invalid_input');
  return value;
}
