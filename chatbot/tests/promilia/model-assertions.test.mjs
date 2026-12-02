import assert from 'node:assert/strict';
import {test} from 'node:test';
import {answerNumber, answerTime, battlePanel, calculationCoverage, captureCardAnswer, factInReply, hasAnswerNumber, heroPanel, teamBaseLevel, verifiedResult} from './model-assertions.mjs';

test('actual answer numbers allow two-decimal presentation, not nearby inputs or zero', () => {
  answerNumber('期望130.15，材料1,970', 130.14999999999998, 'damage');
  answerNumber('期望130.15，材料1,970', 1970, 'material');
  assert(!hasAnswerNumber('伤害130，日期2026-12-02，零库存0', 130.15));
  assert(!hasAnswerNumber('0', .424285));
  assert.throws(() => answerNumber('960', 961, 'material'));
  assert.throws(() => hasAnswerNumber('0', undefined));
});
test('answer number punctuation separates values and only valid thousands groups are joined', () => {
  for (const reply of ['期望32.36，95% 59', '期望32.36,95% 59', '期望32.36, 95% 59']) {
    answerNumber(reply, 32.35625916280109, 'capture expectation');
    answerNumber(reply, 95, 'percentile');
    assert(!hasAnswerNumber(reply, 32.3695)); assert(!hasAnswerNumber(reply, 323695));
  }
  for (const reply of ['材料1,970.25，评分30', '材料1,970.25,95%']) answerNumber(reply, 1970.25, 'material');
  answerNumber('伤害1,234,567.89', 1234567.89, 'damage');
  answerNumber('变化-1,970.25', -1970.25, 'delta');
  for (const [reply, wrong] of [['1，970', 1970], ['1,2,3', 123], ['12,34.56', 1234.56], ['1,234,5678', 12345678]])
    assert(!hasAnswerNumber(reply, wrong), 'punctuation fabricated a number');
  assert(!hasAnswerNumber('32.35，95%', 32.35625916280109));
});
test('time checks accept correctly converted units but not an arbitrary small number', () => {
  for (const reply of ['1527.43秒', '25.46分钟', '0.42小时']) answerTime(reply, 1527.428571, 'collection');
  assert.throws(() => answerTime('0小时；评分1', 1527.428571, 'collection'));
  assert.throws(() => answerTime('约1527秒，即25分27秒', 1527.428571, 'collection'));
});
test('capture replies must use actual first-throw rates, not zero-padded rounded panel displays', () => {
  const card = {id: 7, name: '合成甲的星结卡'}, row = {card, base: {percent: 12.346}, firstPanel: 12.3, expected: 5.6789};
  const record = {output: {results: [row]}};
  captureCardAnswer(record, '合成甲：首投12.35%，期望5.68次', card);
  for (const reply of ['合成甲：首投12.30%，期望5.68次', '合成甲：首投12.35%，期望5.67次', '首投12.35%，期望5.68次'])
    assert.throws(() => captureCardAnswer(record, reply, card));
  assert.throws(() => captureCardAnswer({output: {results: []}}, '合成甲：首投12.35%，期望5.68次', card));
  assert.throws(() => captureCardAnswer(record, '合成甲：首投12.35%，期望5.68次', {...card, id: '7'}));
  assert.throws(() => captureCardAnswer(record, '合成甲：首投12.35%，期望5.68次', {...card, name: '错误名称'}));
});
test('battle panel evidence needs its actual normalized hero/config and answer, not a redundant API call', () => {
  const config = {level: 20, rank: 1, grade: 0, favorability: 1, runeSlots: []};
  const record = {input: {members: [{heroId: 'a', config}]}, output: {panels: [{heroId: 'a', config: structuredClone(config),
    level: 20, rank: 1, grade: 0, rows: [{id: '1', total: 116.209999999}]}]}};
  assert.equal(battlePanel(record, '攻击116.21', 'Lv20'), record.output.panels[0]);
  for (const mutate of [row => {row.output.panels = [];}, row => {row.output.panels[0].heroId = 'b';},
    row => {row.output.panels[0].config.level = 40;}, row => {row.output.panels[0].config.favorability = 10;},
    row => {row.output.panels[0].level = 40;}, row => {row.output.panels[0].rows = [];}]) {
    const wrong = structuredClone(record); mutate(wrong); assert.throws(() => battlePanel(wrong, '攻击116.21', 'Lv20'));
  }
  assert.throws(() => battlePanel(record, '攻击116.20', 'Lv20'));
});
test('independent operation coverage only counts successful formal calls, never inferred battle suboperations', () => {
  const call = (operation, status = 'ok', resultId = 'stored') => ({tool: 'kurumi_promilia', args: {action: 'calculate', operation}, value: {status, resultId}});
  assert.deepEqual(calculationCoverage([call('battle')]), ['battle']);
  assert.deepEqual(calculationCoverage([call('hero_stats', 'error'), call('hero_stats', 'ok', null), {...call('hero_stats'), tool: 'other'},
    {...call('hero_stats'), args: {action: 'result', operation: 'hero_stats'}}]), []);
  assert.deepEqual(calculationCoverage([call('hero_stats'), call('battle', 'needs_projection'), call('hero_stats')]), ['battle', 'hero_stats']);
});
test('standalone hero panel checks attack, hp and defense by actual native attribute IDs', () => {
  const record = {input: {heroId: 'a', config: {level: 20}}, output: {heroId: 'a', config: {level: 20},
    rows: [{id: '1', total: 116.212}, {id: '5', total: 497.864}, {id: '3', total: 20.3698}]}};
  heroPanel(record, '攻击116.21、生命497.86、防御20.37');
  for (const mutate of [row => {row.output.heroId = 'b';}, row => {row.output.config.level = 40;},
    row => {row.output.rows[1].id = '2';}, row => {row.output.rows[1].total = 498;}]) {
    const wrong = structuredClone(record); mutate(wrong); assert.throws(() => heroPanel(wrong, '攻击116.21、生命497.86、防御20.37'));
  }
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
test('structured numeric facts bind the actual field and level, not unrelated numbers or another row', () => {
  const data = {levels: [{level: 1, attack: 28, defense: 505}, {level: 50, hp: 8016}]};
  assert.equal(factInReply(data, 'Lv.1：攻击 28、防御505', '合成敌人')?.kind, 'numeric-field');
  assert.equal(factInReply(data, '50级：生命8,016', '合成敌人')?.matched.level, 50);
  assert(factInReply({critRate: 0}, '暴击率0', '合成敌人'));
  for (const reply of ['Lv.2攻击28', 'Lv.1攻击29，Lv.2攻击28', '来源 https://promilia.wiki/enemy/28', '2026-12-02，505项', '攻击1，等级28', 'Lv.1攻击未知，之后28', '攻击28']) {
    assert.equal(factInReply(data, reply, '合成敌人'), null, reply);
  }
});
test('corrected trials still need every input and answer assertion; unexpected verifier errors propagate', () => {
  const candidates = [{level: 12, damage: 18}, {level: 1, damage: 14}, {level: 1, damage: 15}];
  const verify = row => {assert.equal(row.level, 1); answerNumber('最终期望14.00', row.damage, 'corrected damage');};
  assert.equal(verifiedResult(candidates, verify, 'candidate'), candidates[1]);
  assert.deepEqual(candidates.map(row => row.level), [12, 1, 1]);
  assert.throws(() => verifiedResult(candidates.slice(0, 1), verify, 'candidate'), /no verified candidate/);
  assert.throws(() => verifiedResult(candidates.slice(2), verify, 'candidate'), /actual corrected damage/);
  assert.throws(() => verifiedResult([], verify, 'candidate'), /no verified candidate/);
  assert.throws(() => verifiedResult(candidates, () => {throw new TypeError('verifier bug');}, 'candidate'), /verifier bug/);
});
