// Reply assertions use the actual stored business result, never an answer injected into the prompt.
import assert from 'node:assert/strict';

export function hasAnswerNumber(reply, value) {
  assert(Number.isFinite(value), 'non-finite expected answer');
  const numbers = [...reply.replaceAll(',', '').replaceAll('，', '').matchAll(/-?\d+(?:\.\d+)?/gu)].map(match => Number(match[0]));
  return numbers.some(number => Math.abs(number - value) <= .0051); // presentation rounded to two decimal places
}
export function answerNumber(reply, value, label) {
  assert(hasAnswerNumber(reply, value), 'answer missing actual ' + label + '=' + value);
}
export function answerTime(reply, seconds, label) {
  assert(seconds > 0 && [seconds, seconds / 60, seconds / 3600].some(value => hasAnswerNumber(reply, value)),
    'answer missing actual ' + label + '=' + seconds + ' seconds (or minutes/hours)');
}
export function teamBaseLevel(members, level) {
  assert(Array.isArray(members) && members.length, 'no normalized team');
  for (const member of members) {
    const values = Object.values(member.skillLevels ?? {});
    assert(values.length && values.every(value => value === level), 'team member ' + member.heroId + ' does not use requested base skill level ' + level);
  }
}
export function verifiedResult(candidates, verify, label) {
  let failure;
  for (const candidate of candidates.toReversed()) {
    try {verify(candidate); return candidate;} catch (error) {
      if (error.code !== 'ERR_ASSERTION') throw error;
      failure ??= error;
    }
  }
  assert.fail('no verified ' + label + (failure ? ': ' + failure.message : ''));
}

const cleanText = value => value.normalize('NFKC').replace(/<[^>]*>/gu, '').replace(/[^\p{L}\p{N}]/gu, '');
// UI labels for typed numeric fields, not expected answers. Level-dependent rows
// must match in their own level segment; naked numbers/dates/URLs are not facts.
const numericLabels = {attack: ['攻击力', '攻击', 'attack'], defense: ['防御力', '防御', 'defense'], hp: ['生命值', '生命', 'hp'],
  weaknessPoint: ['弱点击破值', 'weaknessPoint'], critRate: ['暴击率', 'critRate'], critDamage: ['暴击伤害', '暴伤', 'critDamage']};
function numericFact(value, location, clauses) {
  if (!value || Array.isArray(value) || typeof value !== 'object') return null;
  for (const [key, aliases] of Object.entries(numericLabels)) {
    if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) continue;
    for (const clause of clauses) {
      const levels = [...clause.matchAll(/\bLv\.?\s*(\d+)|等级\s*(?:为|[:：=])?\s*(\d+)|(\d+)\s*级/giu)];
      const segments = value.level === undefined ? [clause] : levels.flatMap((match, index) => Number(match[1] ?? match[2] ?? match[3]) === value.level
        ? [clause.slice(match.index + match[0].length, levels[index + 1]?.index)] : []);
      for (const segment of segments) {
        const pattern = new RegExp('(?:' + aliases.join('|') + ')\\s*(?:为|是|[:：=])?\\s*(-?\\d+(?:,\\d{3})*(?:\\.\\d+)?)', 'giu');
        for (const match of segment.matchAll(pattern)) if (Math.abs(Number(match[1].replaceAll(',', '')) - value[key]) <= .0051) {
          return {path: location + '/' + key, matched: {label: key, value: value[key], ...(value.level === undefined ? {} : {level: value.level})}, kind: 'numeric-field'};
        }
      }
    }
  }
  return null;
}
export function factInReply(data, reply, title) {
  const text = cleanText(reply), titleText = cleanText(title);
  const clauses = reply.replace(/https?:\/\/[^\s<>]+/gu, '').replace(/20\d\d[-/]\d{1,2}[-/]\d{1,2}/gu, '').split(/[\n。；;]/u);
  const visit = (value, location = '') => {
    const numeric = numericFact(value, location, clauses); if (numeric) return numeric;
    // A labelled attribute is evidence too: a correct paraphrase need not copy six
    // consecutive characters. Bind the value to its actual label in the same clause;
    // unrelated dates, links and bare numbers cannot count as a fact.
    if (value && !Array.isArray(value) && typeof value === 'object' && typeof value.label === 'string'
      && ['string', 'number'].includes(typeof value.value)) {
      const label = cleanText(value.label), leaf = String(value.value);
      if (label.length >= 2) for (const clause of clauses) {
        const normalized = cleanText(clause), at = normalized.indexOf(label);
        if (at < 0) continue;
        const tail = normalized.slice(at + label.length, at + label.length + 80);
        if (/^-?\d+(?:\.\d+)?$/u.test(leaf)) {
          const rawAt = clause.indexOf(value.label), rawTail = rawAt < 0 ? '' : clause.slice(rawAt + value.label.length, rawAt + value.label.length + 80);
          const number = /-?\d+(?:\.\d+)?/u.exec(rawTail);
          if (number && Number(number[0]) === Number(leaf)) return {path: location + '/value', matched: {label: value.label, value: value.value}, kind: 'labelled-value'};
        } else if (cleanText(leaf).length >= 2 && leaf !== title && tail.includes(cleanText(leaf))) {
          return {path: location + '/value', matched: {label: value.label, value: value.value}, kind: 'labelled-value'};
        }
      }
    }
    if (typeof value === 'string' && value !== title && /[\p{Script=Han}]/u.test(value) && !/^https?:/u.test(value)) {
      const leaf = cleanText(value);
      for (let index = 0; index <= leaf.length - 6; index++) {
        const match = leaf.slice(index, index + 6);
        if (!titleText.includes(match) && text.includes(match)) return {path: location, matched: match, kind: 'text-span'};
      }
    }
    if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) {
      if (/^(?:id|title|name|label|url|href|source\w*|schemaVersion|module|uid|notice|status)$/u.test(key)) continue;
      const found = visit(child, location + '/' + key); if (found) return found;
    }
    return null;
  };
  return visit(data);
}
