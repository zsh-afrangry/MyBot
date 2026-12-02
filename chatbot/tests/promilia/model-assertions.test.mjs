import assert from 'node:assert/strict';
import {test} from 'node:test';
import {answerNumber, answerTime, factInReply, hasAnswerNumber, teamBaseLevel} from './model-assertions.mjs';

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
  assert.throws(() => answerTime('约1527秒，即25分27秒', 1527.428571, 'collection'));
});
test('team level checks reject omitted or maximum support levels rather than trusting a reply claim', () => {
  teamBaseLevel([{heroId: 'a', skillLevels: {a1: 1, a2: 1}}, {heroId: 'b', skillLevels: {b1: 1}}], 1);
  for (const skillLevels of [undefined, {}, {b1: 12}, {b1: 1, b2: 12}]) {
    assert.throws(() => teamBaseLevel([{heroId: 'b', skillLevels}], 1));
  }
});
test('catalog facts accept labelled source values without requiring a verbatim long quote', () => {
  const data = {title: '合成矿场', attributes: [{label: '等级', value: '1'}, {label: '建造数量上限', value: 2}]};
  assert.equal(factInReply(data, '合成矿场等级为Lv.1，是一种建筑。', data.title)?.kind, 'labelled-value');
  assert.equal(factInReply(data, '建造数量上限：2。', data.title)?.path, '/attributes/1/value');
  for (const reply of ['合成矿场', '建造数量上限未查到', '等级20，核对日期2026-12-01', '等级来源 https://promilia.wiki/home/1', '同一矿场有1项。']) {
    assert.equal(factInReply(data, reply, data.title), null);
  }
  assert(factInReply({body: '这是合成材料的采集建筑。'}, '它是合成材料的采集建筑。', data.title));
});
