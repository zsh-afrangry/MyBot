import assert from 'node:assert/strict';
import {test} from 'node:test';
import {answerNumber, answerTime, hasAnswerNumber} from './model-assertions.mjs';

test('actual answer numbers allow two-decimal presentation, not nearby inputs or zero', () => {
  answerNumber('期望130.15，材料1,970', 130.14999999999998, 'damage');
  answerNumber('期望130.15，材料1,970', 1970, 'material');
  assert(!hasAnswerNumber('伤害130，日期2026-12-02，零库存0', 130.15));
  assert(!hasAnswerNumber('0', .424285));
  assert.throws(() => answerNumber('960', 961, 'material'));
  assert.throws(() => hasAnswerNumber('0', undefined));
});
test('time checks accept correctly converted units but not an arbitrary small number', () => {
  for (const reply of ['1527.43秒', '25.46分钟', '0.42小时']) answerTime(reply, 1527.428571, 'collection');
  assert.throws(() => answerTime('0小时；评分1', 1527.428571, 'collection'));
});
