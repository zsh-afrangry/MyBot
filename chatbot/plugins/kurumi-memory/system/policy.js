// Document 29 record validation and L0 retrieval policy; no database or transport.
import fs from 'node:fs';
import {CREDENTIAL_PATTERN,normalize} from '../../../packages/memory-continuity/facts.js';
const fail=code=>Object.assign(Error(code),{code});
export const NOTICE_V3 = '# 个人记忆\n\n<!-- KURUMI_MEMORY_SYSTEM_V3 -->\n记录、版本、原文镜像与遗忘遮罩由受限记忆工具管理，唯一事实保存在 .kurumi-memory/state.sqlite。\n本文件不保存正文。原文只追加；遗忘遮罩不删除原聊天或开发日志。\n';
const schemaFile = new URL('./schema.sql', import.meta.url);
export const SCHEMA_V3 = fs.existsSync(schemaFile) ? fs.readFileSync(schemaFile, 'utf8') : '';
export const recordText = value => {
  if (typeof value !== 'string' || !value.trim() || value.length > 12000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value) || CREDENTIAL_PATTERN.test(value)) throw fail('invalid_memory_text');
  return value.trim();
};

const hanStopwords = '今天 昨天 明天 最近 现在 刚才 真的 真难 好难 难受 觉得 感觉 有点 非常 还是 就是 但是 因为 所以 如果 什么 怎么 为什么 可以 不能 已经 一下 这个 那个 时候 东西 事情 问题 希望 应该';
const stopwords = new Set((hanStopwords + ' today yesterday tomorrow recently now really feel feeling very just but because so if what how why can cannot already this that when thing things problem hope should the and for with from have has are was were you your my').split(' '));
const hanSeparator = new RegExp(hanStopwords.split(' ').sort((a,b)=>b.length-a.length).join('|'),'gu');
const meaningful = term => term.length >= 2 && !stopwords.has(term);

// Whole phrases/entities only: sliding Han bigrams turn generic emotion into unrelated hits.
export function queryEntities(raw) {
  const input = String(raw ?? '').normalize('NFKC').toLowerCase(), terms = new Set();
  const add = term => {const value=normalize(term);if(meaningful(value))terms.add(value);};
  for (const match of input.matchAll(/《([^》\r\n]+)》|“([^”\r\n]+)”/gu)) {
    const phrase=match[1]??match[2];
    if (phrase.split(hanSeparator).some(part=>meaningful(normalize(part)))) add(phrase);
  }
  for (const match of input.matchAll(/[a-z0-9]{2,}/gu)) add(match[0]);
  for (const match of input.matchAll(/[\p{Script=Han}]+/gu)) for (const part of match[0].split(hanSeparator)) add(part);
  return [...terms];
}

export function scoreRecall(record, raw, terms, now) {
  const normalized = normalize(raw), body = normalize(record.text);
  const labels = record.kind === 'topic_impression' ? [record.attrs.topic,...(Array.isArray(record.attrs.aliases)?record.attrs.aliases:[])]
    : [...(Array.isArray(record.attrs.topics)?record.attrs.topics:[]),...(Array.isArray(record.attrs.aliases)?record.attrs.aliases:[])];
  const matchedLabels = labels.filter(label=>typeof label==='string' && normalize(label) && normalized.includes(normalize(label))).map(normalize);
  const overlap = terms.filter(term=>body.includes(term));
  let score = overlap.length * (record.kind==='topic_impression'?3:4);
  if (matchedLabels.length) {
    if (record.kind==='topic_impression') {
      const age=Math.max(0,now-Date.parse(record.attrs.lastOccurredAt??record.valid_from));
      const recency=2*Math.max(0,1-age/(30*86400000));
      score += 10 + (record.attrs.importance??3)*0.5 + recency;
    } else score += 8;
  }
  return {score,matchedTerms:[...new Set([...matchedLabels,...overlap])]};
}

const label = (value, maximum) => typeof value==='string' && value.trim().length>0 && value.length<=maximum && !/[\x00-\x1f\x7f]/u.test(value) && !CREDENTIAL_PATTERN.test(value);
export function isoTimestamp(value) {
  if (typeof value!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(value) || !Number.isFinite(Date.parse(value))) return false;
  return new Date(value.slice(0,10)+'T00:00:00Z').toISOString().slice(0,10)===value.slice(0,10) && Number(value.slice(11,13))<24;
}
export function validateTopicAttributes(attrs, validId) {
  if (!label(attrs.topic,80)
    || attrs.aliases!==undefined && (!Array.isArray(attrs.aliases) || attrs.aliases.length>16 || !Array.from(attrs.aliases).every(value=>label(value,40)))
    || attrs.tone!==undefined && !['vent','casual','task','mixed'].includes(attrs.tone)
    || attrs.importance!==undefined && (!Number.isInteger(attrs.importance) || attrs.importance<1 || attrs.importance>5)
    || attrs.episodeIds!==undefined && (!Array.isArray(attrs.episodeIds) || attrs.episodeIds.length>50 || !Array.from(attrs.episodeIds).every(validId))
    || ['lastOccurredAt','lastMentionedAt'].some(key=>attrs[key]!==undefined && !isoTimestamp(attrs[key]))) throw fail('invalid_memory_attributes');
}
