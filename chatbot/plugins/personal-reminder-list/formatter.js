import {localTime, parseDeadline} from './time.js';

export const DEFAULT_DIGEST_FORMAT = Object.freeze({
  numbering: 'none',
  fieldOrder: Object.freeze(['ddl', 'content', 'note']),
  showItemId: true,
  sortBy: 'api_default',
});

export function normalizeDigestFormat(input, base = DEFAULT_DIGEST_FORMAT) {
  for (const value of [base, ...(input === undefined ? [] : [input])]) {
    if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw Error('Digest format must be a plain object');
    if (Object.keys(value).some(key => !Object.hasOwn(DEFAULT_DIGEST_FORMAT, key))) throw Error('Unknown digest format fields');
  }
  const format = {...base, ...input};
  if (!['none', 'dot', 'comma', 'alpha'].includes(format.numbering)) throw Error('Digest format numbering must be none, dot, comma or alpha');
  if (!Array.isArray(format.fieldOrder) || format.fieldOrder.length !== 3
    || !DEFAULT_DIGEST_FORMAT.fieldOrder.every(field => format.fieldOrder.includes(field))) throw Error('Digest format fieldOrder must be an exact permutation of ddl, content and note');
  if (typeof format.showItemId !== 'boolean') throw Error('Digest format showItemId must be boolean');
  if (!['api_default', 'ddl_asc'].includes(format.sortBy)) throw Error('Digest format sortBy must be api_default or ddl_asc');
  return {...format, fieldOrder: [...format.fieldOrder]};
}

function alphaLabel(index) {
  let label = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return label;
}

function deadline(item) {
  if (!item.ddl) return Infinity;
  if (Number.isFinite(item.deadlineMs)) return item.deadlineMs;
  // The shared API supplies local dates without an epoch; sort date-only DDLs
  // at 23:59 in Asia/Shanghai while keeping their displayed value intact.
  return parseDeadline(item.ddl).deadlineMs - (item.ddl.length === 10 ? 60000 : 0);
}

function itemBlocks(items, input) {
  const format = normalizeDigestFormat(input);
  const sorted = format.sortBy === 'ddl_asc'
    ? items.map((item, index) => ({item, index, deadline: deadline(item)}))
      .sort((a, b) => a.deadline - b.deadline || a.index - b.index).map(row => row.item)
    : items;
  return sorted.map((item, index) => {
    const prefix = {none: '事项：', dot: `${index + 1}. `, comma: `${index + 1}、`, alpha: `${alphaLabel(index)}. `}[format.numbering];
    const ddl = item.ddl ? item.ddl.replace('T', ' ') + (item.ddl.length === 10 ? ' 当日结束' : '') : '未设 DDL';
    const fields = {ddl: `DDL：${ddl}`, content: item.content ? `内容：${item.content}` : null, note: item.note ? `备注：${item.note}` : null};
    return [`${prefix}${item.title}${format.showItemId ? `〔${item.id}〕` : ''}`,
      ...format.fieldOrder.map(field => fields[field]).filter(Boolean)].join('\n');
  });
}

export function digestFacts(items, at, format) {
  return [`未完成：${items.length}项；快照：${localTime(at).slice(0, 16).replace('T', ' ')}（Asia/Shanghai）`, ...itemBlocks(items, format)];
}
export function formatDigest(items, at, format) {
  if (!items.length) return '';
  return [`提醒列表 · ${localTime(at).slice(0, 16).replace('T', ' ')}（Asia/Shanghai）`, `未完成 ${items.length} 项：`, ...itemBlocks(items, format)].join('\n');
}
