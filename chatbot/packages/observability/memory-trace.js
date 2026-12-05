// Allowlisted memory diagnostics shared by the writer and read-only query views.
// Never copy prompts, record bodies, tool arguments/results or arbitrary errors.
import {redactText} from './index.js';

const identifier = value => typeof value==='string' && /^[a-f0-9]{12,64}$/u.test(value);
const count = value => Number.isSafeInteger(value) && value>=0 ? value : 0;
function term(value, maximum) {
  if (typeof value!=='string' || !value.trim() || value.length>maximum || /[\p{C}\r\n]/u.test(value)) return null;
  const clean=redactText(value.normalize('NFKC').trim());
  return clean!==value.normalize('NFKC').trim() || /bearer\s|password|passwd|api[ _-]?key|access[ _-]?token|密码|口令|私钥|-----BEGIN|https?:\/\/|[\w.+-]+@[\w.-]+\.\w+|\d{7,}/iu.test(clean) ? '[REDACTED]' : clean.slice(0,maximum);
}
export function sanitizeMemoryHits(hits) {
  return (Array.isArray(hits)?hits:[]).filter(hit=>hit && identifier(hit.recordId) && typeof hit.kind==='string' && /^[a-z][a-z0-9_-]{0,39}$/u.test(hit.kind)).slice(0,128).map(hit=>({
    recordId:hit.recordId,kind:hit.kind,topic:term(hit.topic,80),
    matchedTerms:[...new Set((Array.isArray(hit.matchedTerms)?hit.matchedTerms:[]).map(value=>term(value,40)).filter(Boolean))].slice(0,16),
    score:Number.isFinite(hit.score)?Math.max(0,hit.score):0,
  }));
}
export function sanitizeMemoryRecall(data = {}) {
  return {hits:sanitizeMemoryHits(data?.hits),recordCount:count(data?.recordCount),injectedChars:count(data?.injectedChars),revision:count(data?.revision),generation:count(data?.generation)};
}
export function sanitizeMemoryChange(data = {}) {
  return {action:['write','revise','supersede','retract','forget'].includes(data?.action)?data.action:'unknown',
    ids:[...new Set((Array.isArray(data?.ids)?data.ids:[]).filter(identifier))].slice(0,128),revision:count(data?.revision),generation:count(data?.generation)};
}
