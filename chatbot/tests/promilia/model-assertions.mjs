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
