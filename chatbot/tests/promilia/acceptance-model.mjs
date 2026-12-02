// Side effects: paid configured model + real public Wiki GETs, official isolated Gateway,
// synthetic owner and loopback OneBot; temporary SQLite/session state only. No real QQ,
// production identities/state, personal imports or browser access. Requires explicit --model.
// --suite core|catalog|calculations|heldout|all; --case selects one registered coverage group.
// Reports and synthetic dialogue evidence must use a NEW path in ignored test-output/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {compileAccessConfig} from '../../packages/access-control/config.js';
import {ownerPolicy} from '../access-control/fixtures.mjs';
import {withHostControl} from '../access-control/host-config.mjs';
import {startIsolatedGateway} from '../acceptance/isolated-gateway.mjs';
import {captureDialogueEvidence} from '../acceptance/dialogue-evidence.mjs';
import {FIXTURE_CONTEXT_WINDOW, readFixtureJson} from '../acceptance/fixture-model.mjs';
import {configuredModel, relayConfiguredModel, observeToolResults, syntheticPersona} from '../acceptance/configured-dialogue.mjs';
import {createOneBotPeer, textOfSend, waitForAcceptance, waitForOneBotTurn} from '../acceptance/onebot-peer.mjs';
import {scenarioProgress, scenarioSignal} from '../acceptance/scenario-lifecycle.mjs';
import {PromiliaClient} from '../../plugins/kurumi-promilia/client.js';
import {MODULES, MODEL_VERSION} from '../../plugins/kurumi-promilia/policy.js';
import {OPERATIONS} from '../../plugins/kurumi-promilia/calculation-contracts.js';
import {flightProps, publicTextData, readSelection} from '../../plugins/kurumi-promilia/content.js';
import {digest} from '../../plugins/kurumi-promilia/store.js';
import {heldOutQuestions} from './model-questions.mjs';
import {answerNumber, answerTime, battlePanel, calculationCoverage, captureCardAnswer, factInReply, heroPanel, verifiedResult} from './model-assertions.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url)).replace(/\/$/u, ''), flags = process.argv.slice(2);
const arg = key => flags.includes(key) ? flags[flags.indexOf(key) + 1] : undefined;
const out = arg('--out'), suite = arg('--suite') ?? 'core', selectedCase = arg('--case');
assert(flags.includes('--model') && ['core', 'catalog', 'calculations', 'heldout', 'all'].includes(suite));
assert(path.isAbsolute(out ?? '') && out.startsWith(path.join(repo, 'test-output') + path.sep) && !fs.existsSync(out));
const root = fs.mkdtempSync('/tmp/opencode/promilia-model-'), owner = '810311', bot = '810312', token = randomBytes(24).toString('hex');
const workspace = path.join(root, 'workspace'), channel = path.join(root, 'channel'), evidence = out.slice(0, -5) + '-dialogue';
fs.mkdirSync(evidence, {recursive: false, mode: 0o700});
const report = {passed: false, modelVersion: MODEL_VERSION, level: 'official isolated Gateway + formal QQ/Promilia plugins + loopback OneBot + configured paid model + real Wiki',
  realQqSends: 0, paidRequests: 0, suite, cases: [], turns: []};
let gateway, peer, model, upstream, active, fault, config, step, restartCount = 0;
const observe = observeToolResults(), client = new PromiliaClient(), coveredOperations = new Set();
const check = () => {scenarioSignal.throwIfAborted(); peer.check(); if (fault) throw fault;};
const rows = () => {
  const db = new DatabaseSync(path.join(root, 'private/plans.sqlite'), {readOnly: true});
  try {return {plans: db.prepare('SELECT * FROM plans ORDER BY name').all().map(row => ({...row, payload: JSON.parse(row.payload)})),
    results: db.prepare('SELECT * FROM results').all().map(row => ({...row, payload: JSON.parse(row.payload)}))};} finally {db.close();}
};
const formal = (turn, operation) => turn.observed.filter(row => row.tool === 'kurumi_promilia' && row.args.action === 'calculate' && row.args.operation === operation && row.value?.resultId && ['ok', 'needs_projection'].includes(row.value.status));
const inputs = calls => calls.flatMap(row => row.args.batch ?? [row.args.input]);
const computed = (stored, operation) => stored.results.filter(row => row.payload.operation === operation).flatMap(row =>
  (row.payload.items ?? [row.payload]).map((item, index) => ({...item, resultId: row.id, itemPath: row.payload.items ? '/items/' + index : '', sources: row.payload.sources})));
function assertTrial(record, level) {
  const input = record.input, member = input.members[0], config = member.config;
  assert.equal(input.members.length, 1); assert.equal(member.heroId, '101003'); assert.equal(config.level, level);
  assert.equal(config.rank, 1); assert.equal(config.favorability, 1); assert.equal(config.grade, 0);
  assert.deepEqual(config.runeSlots, []); assert(!config.soul.id && config.equipment.every(row => !row.id));
  assert.deepEqual(input.enabledSeries, []); assert(Object.values(input.initialMarks).every(value => value === 0));
  assert.deepEqual(input.target, {defense: 500, level: 60, elementResistance: 0, resistance: 0, suppression: false, pursuitStacks: 0});
  assert.equal(input.actions.length, 1); assert.equal(input.actions[0].skillId, '10100312');
  assert(!input.actions[0].broken && !Object.values(input.actions[0].marksBefore ?? {}).some(Boolean));
  assert.equal(member.skillLevels['10100312'] ?? 1, 1);
}
async function reset() {assert.equal((await gateway.call('sessions.reset', {key: 'agent:main:kurumi-qq:direct:' + owner, reason: 'new'})).ok, true);}
async function start() {
  const proxyEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:https?_proxy|all_proxy|no_proxy)$/iu.test(key)));
  gateway = await startIsolatedGateway({repo, root, token, configure: () => config, env: proxyEnv}); await gateway.ready();
  await waitForAcceptance(peer.connected, 'Promilia loopback OneBot');
  await assert.rejects(gateway.call('kurumi-qq.testInbound', {}, 2000), /unknown method|not found/iu);
}
async function turn(label, message, verify) {
  step = label; scenarioProgress(label, 'started', 'check'); check();
  const startedAt = Date.now(), before = peer.sends.length, event = peer.message(owner, message);
  active = {observed: []}; const inbound = await peer.send(event);
  try {
    await waitForOneBotTurn(channel, [inbound], {timeoutMs: 900000, check});
    const sends = peer.sends.slice(before); assert(sends.length && sends.every(row => row.accepted), 'no accepted loopback reply');
    const reply = sends.map(textOfSend).join('\n'), value = {label, message, reply, observed: active.observed,
      dialogue: captureDialogueEvidence({root, owner, startedAt, finishedAt: Date.now(), messageIds: [String(event.message_id)]})};
    fs.writeFileSync(path.join(evidence, label + '.json'), JSON.stringify(value, null, 2), {flag: 'wx', mode: 0o600});
    report.turns.push({label, requests: report.paidRequests, evidence: path.relative(repo, path.join(evidence, label + '.json')), dialogue: value.dialogue});
    await verify?.(value);
    for (const operation of calculationCoverage(value.observed)) coveredOperations.add(operation);
    report.cases.push({label, passed: true}); scenarioProgress(label, 'passed', 'check');
    console.log(JSON.stringify({label, passed: true, paidRequests: report.paidRequests})); return value;
  } catch (error) {
    fs.writeFileSync(path.join(evidence, label + '-failure.json'), JSON.stringify({message, observed: active.observed, sends: peer.sends.slice(before).map(textOfSend)}, null, 2), {mode: 0o600});
    throw error;
  }
}
async function core() {
  let initialFight, unchangedPlan;
  await turn('core-create', '帮我建立星原开荒对照。寒悠悠单人输出，只比较20级与40级：临阶1、星赐全未开、好感1、定弦0，无灵子与装备。先查资料再用计算器比较面板，并自行选择同一个可用的完整星鸣技预设比较盾前期望伤害；技能基础等级1。目标60级、防御500、元素抗性和通用抗性均0、未破架势、无等级压制；不启用任何可选条件增益、队友或印记。说明选择思路、计算限制和真实来源日期，不宣称全局最优。分别把完整条件、计算结果引用和来源保存为“星原开荒20”和“星原开荒40”两份私有方案，别当成我的账号事实。', value => {
    assert(value.observed.some(row => row.args.action === 'discover'));
    const battle = inputs(formal(value, 'battle'));
    for (const level of [20, 40]) {
      assert(battle.some(input => input.members?.[0]?.heroId === '101003' && input.members[0].config?.level === level && input.actions?.length), 'missing battle candidate ' + level);
    }
    const stored = rows(); assert.equal(stored.plans.length, 2);
    for (const plan of stored.plans) {
      assert.equal(plan.version, 1); assert(plan.name === '星原开荒20' || plan.name === '星原开荒40');
      const refs = stored.results.filter(row => JSON.stringify(plan.payload).includes(row.id)); assert(refs.length, 'plan lacks an actual stored result reference');
      assert(refs.every(row => row.owner === plan.owner));
    }
    const fights = computed(stored, 'battle').filter(row => row.input.actions.length && formal(value, 'battle').some(call => call.value.resultId === row.resultId)), selected = [];
    for (const level of [20, 40]) {
      const plan = stored.plans.find(row => row.name === '星原开荒' + level);
      selected.push(verifiedResult(fights, fight => {
        assertTrial(fight, level);
        assert(JSON.stringify(plan.payload).includes(fight.resultId), 'plan lacks its actual battle result');
        answerNumber(value.reply, fight.output.sequence.totals.expected, 'Lv' + level + ' expected damage');
        battlePanel(fight, value.reply, 'Lv' + level);
      }, 'saved Lv' + level + ' battle'));
      assert(JSON.stringify(plan.payload).includes('https://promilia.wiki/'), 'plan lacks source URL');
    }
    assert.equal(selected[0].input.actions[0].presetId, selected[1].input.actions[0].presetId);
    initialFight = selected[0];
    unchangedPlan = structuredClone(stored.plans.find(row => row.name === '星原开荒40'));
    assert(/promilia\.wiki/u.test(value.reply) && /20\d\d/u.test(value.reply) && /盾前|护盾/u.test(value.reply));
  });
  await reset();
  await turn('core-new-session-update', '续接星原开荒对照：先从已保存方案找回条件，不要把它们当账号事实。将“星原开荒20”仅角色等级改为30级，其他条件不动，名字仍保留“星原开荒20”不改名；从原结果续接输入并重算面板和同一星鸣技伤害，更新原方案而非另建。然后用方案比较能力对照这份与“星原开荒40”，说明差异和依据。', value => {
    assert(value.observed.some(row => row.args.action === 'plan_list'));
    assert(value.observed.some(row => row.args.action === 'plan_get'));
    assert(value.observed.some(row => row.value?.status === 'ok' && row.args.action === 'plan_compare' && new Set(row.args.planIds).size === 2), 'no successful distinct-plan comparison');
    assert(value.observed.some(row => row.args.action === 'result' && row.value?.status === 'ok') || [...formal(value, 'hero_stats'), ...formal(value, 'battle')].some(row => JSON.stringify(row.args).includes('$result')), 'no prior result reuse');
    assert(formal(value, 'battle').length, 'no successful revised battle calculation');
    const stored = rows(); assert.equal(stored.plans.length, 2);
    assert.equal(stored.plans.find(row => row.name === '星原开荒20')?.version, 2);
    assert.equal(stored.plans.find(row => row.name === '星原开荒40')?.version, 1);
    const plan = stored.plans.find(row => row.name === '星原开荒20');
    const revised = verifiedResult(computed(stored, 'battle'), row => {
      assertTrial(row, 30); assert(JSON.stringify(plan.payload).includes(row.resultId), 'updated plan still references old result');
      answerNumber(value.reply, row.output.sequence.totals.expected, 'updated damage');
    }, 'updated saved battle');
    // Battle computes and persists the primary panel too. A second hero_stats call
    // is redundant, not a business requirement; verify the actual recomputed panel.
    battlePanel(revised, value.reply, 'updated');
    assert.equal(revised.input.actions[0].presetId, initialFight.input.actions[0].presetId, 'changed skill preset');
    assert.deepEqual(stored.plans.find(row => row.name === '星原开荒40'), unchangedPlan, 'unrequested plan changed');
    verifiedResult(computed(stored, 'battle'), row => {
      assertTrial(row, 40); assert(JSON.stringify(unchangedPlan.payload).includes(row.resultId)); answerNumber(value.reply, row.output.sequence.totals.expected, 'unchanged damage');
    }, 'unchanged saved battle');
  });
  assert(await gateway.close(), 'gateway did not gracefully stop'); gateway = undefined;
  for (const file of ['openclaw.json', 'gateway.log']) fs.renameSync(path.join(root, file), path.join(root, 'before-restart-' + file));
  await start(); restartCount++; await reset();
  await turn('core-restart-read', '刚重启了，继续星原开荒对照。请从私有存储查询这两份方案，使用方案比较能力对照已存字段，并从方案引用的原始计算记录核对，不要只抄方案摘要，也不要重新试算。核对两份当前实际等级、版本和同一技能期望伤害并比较。注意其中名字带20的方案已经改过等级，不能只看名字。', value => {
    for (const action of ['plan_list', 'plan_get', 'result', 'plan_compare']) assert(value.observed.some(row => row.args.action === action && row.value?.status === 'ok'), 'missing successful restart ' + action);
    assert(!value.observed.some(row => ['calculate', 'plan_save'].includes(row.args.action)), 'read-only restart recalculated or wrote plans');
    assert(/30/u.test(value.reply) && /40/u.test(value.reply));
    assert.equal(rows().plans.length, 2);
    const stored = rows();
    for (const level of [30, 40]) {
      const plan = stored.plans.find(row => row.name === '星原开荒' + (level === 30 ? 20 : level));
      verifiedResult(computed(stored, 'battle'), row => {
        assertTrial(row, level); assert(JSON.stringify(plan.payload).includes(row.resultId)); answerNumber(value.reply, row.output.sequence.totals.expected, 'restarted Lv' + level + ' damage');
      }, 'restarted saved Lv' + level + ' battle');
    }
  });
  report.business = rows();
}
const sectionNames = {hero: '技能与养成', pet: '生态和来源', equipment: '数值与成长来源', soulessence: '技能和背景', items: '用途与来源', vehicle: '获得方式', food: '制作或用途', achievement: '达成条件', home: '等级和建造条件', reading: '章节正文', dungeon: '奖励与敌人', abyss: '关卡和条件', kiboduel: '对手与战斗信息', guide: '规则正文', task: '剧情步骤和分支', enemy: '数值与招式'};
async function catalog() {
  const entries = Object.keys(MODULES);
  for (let index = 0; index < entries.length; index += 2) {
    const label = 'catalog-' + entries[index] + '-' + entries[index + 1]; if (selectedCase && label !== selectedCase) continue;
    const samples = [];
    for (const module of entries.slice(index, index + 2)) {
      const data = (await client.read('catalog', {module})).data, item = data.items[Math.floor(data.items.length * .37)];
      const detail = (await client.read('detail', {module, id: item.id})).data; samples.push({module, item, detail});
    }
    await reset();
    await turn(label, '星原资料查证：' + samples.map(({module, item}) => `请查${MODULES[module].title}“${item.title}”的${sectionNames[module]}`).join('；') + '。每项实际读取对应详情，给至少一条标题以外的具体事实或数值及来源日期；别只贴目录。若确有缺失说清缺失，不猜。', async value => {
      for (const {module, item, detail} of samples) {
        const actual = value.observed.filter(row => row.args.action === 'read' && row.args.target?.module === module && row.args.target.id === item.id && row.value?.status === 'ok');
        assert(actual.length, 'did not read actual detail for ' + module);
        for (const row of actual) {
          const selected = readSelection(publicTextData(detail), {...row.args, offset: row.value.offset ?? 0, limit: row.value.items?.length || row.args.limit || 8});
          for (const key of ['value', 'items', 'text']) if (Object.hasOwn(row.value, key)) assert.deepEqual(row.value[key], selected[key], 'independent detail mismatch ' + module);
          assert(row.value.sources?.some(source => source.sha256 === digest(detail)), 'source hash mismatch ' + module);
        }
        const evidence = actual.map(row => factInReply(row.value.value ?? row.value.items ?? row.value.text, value.reply, item.title)).find(Boolean);
        assert(evidence, 'answer lacks a verifiable non-title fact for ' + module);
        report.cases.push({label: label + ':' + module, entityId: item.id, sourceHash: digest(detail), fact: evidence, passed: true});
        assert(value.reply.includes(item.title), 'answer omitted target ' + module);
      }
      assert(/promilia\.wiki/u.test(value.reply) && /20\d\d/u.test(value.reply));
    });
  }
}
const calculationGroups = [
  {id: 'pet-training-capture', operations: ['pet_stats', 'training', 'capture', 'connection_force'], message: '给小芽狐做一份纯试算：战斗模式20级、六维潜能均3、无因子源脉与继承，算面板；再算攻击潜能从3到9、陪练同档9且只有3只的训练概率和材料。角色等级20、未开连结天赋，算连结力，并用这个连结力比较20级、世界1、小芽狐公开首个合法实例、血量30%、无糕点、图志1时各种星结卡的首投和期望次数。自行查真实对象与卡片，不能猜公式或声称是官方实测概率，给数值、单位、限制和来源。'},
  {id: 'enemy-break-counter', operations: ['enemy_stats', 'break', 'counter'], message: '查敌人目录第一个对象的20级单人基础面板（无副本预设），核对它叫什么。另做独立数值试算：破韧倍率200%、破韧值123.5、标签加成0%、目标两项弱点倍率都100%、低5级且启用等级压制、无夹取，当前剩余槽1000；再算标准档专属反制对最大架势1000、吸收倍率1的扣槽。用计算器区分这两种机制、取整和服务器限制，引用来源。'},
  {id: 'equipment-production-reset', operations: ['hero_stats', 'equipment_stats', 'production', 'reset'], message: '做四个互相独立的星原试算：先单独用角色面板计算器核对寒悠悠20级、临阶1、星赐全关、好感1、定弦0、无灵子无装备的攻击、生命、防御，不做伤害试算。取装备目录首件，分别算等级0和20、品质1、不匹配职业时的主属性；若20超出这件装备的真实上限，说明为何不能算并补算真实上限，不得静默把20当上限。家园孵化评分30、玩家等级100、没有任何额外天赋科技世界增益且正在工作时，算最终孵化秒数；再算北京时间2026年12月1日04:00:00恰好到点之后下一次日、周、月重置，首月跳过不开。自行发现计算能力，给真实名称、数值、单位和来源，不要把它们当成我的账号状态。'},
  {id: 'progression-ranch-collection', operations: ['progression', 'ranch', 'collection'], message: '星原家园开荒计划，都是假设：寒悠悠从1到20级，临阶维持1、星赐不点，零库存、玩家等级20，其余来源配置默认，算材料和时间预算并说明未闭合部分。另读取小芽狐的放牧产物，取它前两种材料各100作为联合需求，手动给3个栏位、每天24小时，无照料员与科技，自动选候选排程。再查林果园的第一个基础产物，需求100，设施启用、每天24小时，自动从合法工种选一只工人、评分1，不选天赋科技世界建筑，算家园采集时间。三部分都实际用计算器，不要用模型心算代替或声称全局最优。'},
];
async function calculations() {
  for (const group of calculationGroups) {
    if (selectedCase && selectedCase !== group.id) continue;
    await reset();
    await turn(group.id, group.message, async value => {
      for (const operation of group.operations) assert(formal(value, operation).length, 'missing successful ' + operation);
      assert(/promilia\.wiki/u.test(value.reply) && /20\d\d/u.test(value.reply));
      const stored = rows(), results = operation => computed(stored, operation).filter(row => formal(value, operation).some(call => call.value.resultId === row.resultId));
      const pick = (operation, verify) => verifiedResult(results(operation), verify, operation);
      for (const operation of group.operations) {
        assert(results(operation).length, 'missing durable calculation result ' + operation);
        assert(results(operation).every(row => row.sources.length && row.sources.every(source => /^[a-f0-9]{64}$/u.test(source.sha256))), 'missing source evidence');
      }
      if (group.id === 'pet-training-capture') {
        pick('pet_stats', pet => {
          assert.equal(pet.input.petId, '500258'); assert.equal(pet.input.config.level, 20);
          assert.equal(pet.input.config.mode, 'battle'); assert.equal(pet.input.config.pulseCount, 0); assert.equal(pet.input.config.inheritanceEnabled, false); assert.deepEqual(pet.input.config.factorIds, []);
          assert(Object.values(pet.input.config.potentials).every(rank => rank === 3));
          answerNumber(value.reply, pet.output.attributes.find(row => row.id === '1').total, 'pet attack');
        });
        pick('training', train => {
          const form = train.input.forms[0], outcome = train.output.rows[0];
          assert.equal(form.petId, '500258'); assert.equal(outcome.dimension.attributeId, '1');
          assert.equal(form.current[form.axisIndex], 3); assert.equal(form.donor[form.axisIndex], 9); assert.equal(form.goal[form.axisIndex], 9);
          assert.equal(form.finite, true); assert.equal(form.donorCount, 3); assert.equal(outcome.status, 'ready');
          answerNumber(value.reply, outcome.plan.expectedSupply, 'training material expectation');
          answerNumber(value.reply, outcome.plan.reachProbability * 100, 'training reach percent');
        });
        const force = pick('connection_force', row => {assert.equal(row.input.level, 20); assert.deepEqual(row.input.talentIds, []); answerNumber(value.reply, row.output.total, 'connection force');});
        const captureData = flightProps((await client.read('resource', {resource: 'capture'})).data, 'data'), cards = captureData.cards;
        // Cover every public card, allowing separate calls/batches or a single all-card result.
        for (const card of cards) pick('capture', capture => {
          assert.equal(capture.input.force, force.output.total);
          for (const [key, expected] of Object.entries({level: 20, hp: 30, world: 1, cake: false, surveyLevel: 1})) assert.equal(capture.input[key], expected);
          assert.equal(capture.output.blocked, false); assert(capture.output.target.name.includes('小芽狐'));
          assert(capture.sources.some(source => source.sha256 === digest(captureData)), 'capture source changed during verification');
          captureCardAnswer(capture, value.reply, card);
        });
      } else if (group.id === 'enemy-break-counter') {
        const enemyId = (await client.read('catalog', {module: 'enemy'})).data.items[0].id;
        pick('enemy_stats', enemy => {assert.equal(enemy.input.enemyId, enemyId); assert.equal(enemy.input.level, 20); assert.equal(enemy.input.players, 1); assert(!enemy.input.presetId); answerNumber(value.reply, enemy.output.hp, 'enemy hp');});
        pick('break', breaking => {
          for (const [key, expected] of Object.entries({breakPercent: 200, breakValue: 123.5, tagBonusPercent: 0, targetWeaknessPercent: 100, targetElementWeaknessPercent: 100, levelDeficit: 5, suppressionEnabled: true, minClamp: -1, maxClamp: -1, currentRemainingStance: 1000})) assert.equal(breaking.input[key], expected);
          answerNumber(value.reply, breaking.output.estimatedDeduction, 'break deduction');
        });
        pick('counter', counter => {assert.equal(counter.input.tier, 'standard'); assert.equal(counter.input.maxStance, 1000); assert.equal(counter.input.absorptionMultiplier, 1); answerNumber(value.reply, counter.output.estimatedDeduction, 'counter deduction');});
      } else if (group.id === 'equipment-production-reset') {
        pick('hero_stats', hero => {
          assert.equal(hero.input.heroId, '101003');
          const config = hero.input.config;
          for (const [key, expected] of Object.entries({level: 20, rank: 1, favorability: 1, grade: 0})) assert.equal(config[key], expected);
          assert.deepEqual(config.runeSlots, []); assert(!config.soul.id && config.equipment.every(row => !row.id));
          heroPanel(hero, value.reply);
        });
        const equipmentId = (await client.read('catalog', {module: 'equipment'})).data.items[0].id;
        const data = (await client.read('resource', {resource: 'hero-loadout'})).data.equipment.find(row => row.id === equipmentId);
        for (const level of [0, Math.min(20, data.maxLevel)]) {
          pick('equipment_stats', equipment => {
            assert.equal(equipment.input.level, level); assert.equal(equipment.input.equipmentId, equipmentId);
            assert.equal(equipment.input.quality, 1); assert(equipment.output.main.every(row => row.matched === false && row.matchBonus === 0), 'profession must not match');
            answerNumber(value.reply, equipment.output.main[0].total, 'equipment main attribute');
          });
        }
        if (data.maxLevel < 20) {
          assert(!results('equipment_stats').some(row => row.input.level === 20), 'invalid level silently accepted');
          assert(/上限|最大等级|最高等级/u.test(value.reply) && /不能|无法|超出|超过|不合法|无效|拒绝|不支持|没有20/u.test(value.reply), 'invalid requested level not disclosed');
          answerNumber(value.reply, data.maxLevel, 'actual equipment max level');
        }
        pick('production', production => {
          assert.equal(production.input.profileId, 'hatching'); assert.equal(production.input.score, 30); assert.equal(production.input.working, true); assert.equal(production.input.playerLevel, 100); assert.equal(production.input.baseSeconds, null);
          for (const key of ['talentIds', 'technologyIds', 'worldBuildingIds']) assert.deepEqual(production.input[key], []);
          answerNumber(value.reply, production.output.finalSeconds, 'hatching seconds');
        });
        for (const period of ['daily', 'weekly', 'monthly']) pick('reset', reset => {assert.equal(reset.input.period, period); assert.equal(Date.parse(reset.input.at), Date.parse('2026-12-01T04:00:00+08:00')); assert.equal(reset.input.firstMonthSkip, false); assert(Date.parse(reset.output.nextResetAt) > Date.parse(reset.input.at));});
      } else {
        pick('progression', progression => {
          const target = progression.input.targets[0];
          assert.equal(target.id, '101003'); assert.equal(target.currentLevel, 1); assert.equal(target.level, 20); assert.equal(target.currentRank, 1); assert.equal(target.rank, 1); assert.deepEqual(target.runes, []);
          assert.deepEqual(progression.input.inventory, {}); assert.equal(progression.input.config.playerLevel, 20);
        });
        const model = (await client.read('resource', {resource: 'progression-planner'})).data;
        const needs = Object.fromEntries(model.ranch.pets.find(row => row.id === '500258').outputs.slice(0, 2).map(row => [row.key, 100]));
        pick('ranch', ranch => {
          assert.deepEqual(ranch.input.needs, needs); assert.equal(ranch.input.config.slots, 3); assert.equal(ranch.input.config.slotMode, 'manual'); assert(!ranch.input.config.caretakerId && !ranch.input.config.technologyIds?.length);
          assert.equal(ranch.output.hours, 24); assert(ranch.output.seconds > 0 && !ranch.output.unresolved.length); answerTime(value.reply, ranch.output.seconds, 'ranch');
        });
        const facility = model.homeCollection.facilities.find(row => row.name === '林果园');
        pick('collection', collection => {
          assert.deepEqual(collection.input.needs, {[facility.products[0].key]: 100});
          const config = collection.input.config.facilities?.[facility.id]; assert(config, 'missing requested collection facility');
          const worker = model.homeCollection.workers.find(row => row.id === config.workerId);
          assert(worker?.labor.some(row => row.id === facility.laborId)); assert.equal(config.score, 1); assert(config.enabled !== false && config.working !== false);
          assert.equal(config.hoursPerDay ?? 24, 24); assert(!config.talentId && !config.technologyIds?.length && !config.worldIds?.length);
          assert(collection.output.seconds > 0 && !collection.output.unresolved.length); answerTime(value.reply, collection.output.seconds, 'collection');
        });
      }
    });
  }
}
async function heldout() {
  for (const question of heldOutQuestions) {
    if (selectedCase && selectedCase !== question.id) continue;
    await reset();
    await turn(question.id, question.message, value => {
      const stored = rows(), results = operation => computed(stored, operation).filter(row => formal(value, operation).some(call => call.value.resultId === row.resultId));
      question.verify({value, results, assert, answerNumber});
      assert(/promilia\.wiki/u.test(value.reply) && /20\d\d/u.test(value.reply));
    });
    report.questionSources ??= []; report.questionSources.push({id: question.id, inspirationOnly: question.sources});
  }
}
try {
  for (const directory of [workspace, channel, path.join(root, 'media')]) fs.mkdirSync(directory, {mode: 0o700});
  fs.writeFileSync(path.join(root, 'token'), token, {mode: 0o600});
  peer = await createOneBotPeer({token, botId: bot, subjects: [owner], maxSends: 500});
  upstream = configuredModel(repo); report.primaryModel = upstream.primary;
  model = http.createServer(async (request, reply) => {
    try {
      check(); assert(active && ++report.paidRequests <= 1500, 'unexpected model loop');
      const body = await readFixtureJson(request); observe(body.messages ?? [], active.observed);
      await relayConfiguredModel(upstream, body, reply, {maxTokens: upstream.maxTokens, timeoutMs: 300000});
    } catch (error) {fault ??= error; if (!reply.headersSent) reply.writeHead(400, {'Content-Type': 'application/json'}); reply.end('{"error":{"message":"promilia model acceptance failed"}}');}
  }).listen(0, '127.0.0.1'); await once(model, 'listening');
  const names = ['kurumi-qq', 'kurumi-promilia'], policy = ownerPolicy(owner);
  config = withHostControl(compileAccessConfig({
    models: {catalogRefresh: {enabled: false}, providers: {relay: {baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', api: 'openai-completions', apiKey: 'synthetic',
      models: [{id: 'relay', name: 'relay', reasoning: upstream.reasoning, input: ['text'], contextWindow: upstream.contextWindow ?? FIXTURE_CONTEXT_WINDOW, maxTokens: upstream.maxTokens}]}}},
    agents: {ownership: 'explicit', defaults: {workspace, systemAgent: {agentId: 'main'}, model: {primary: 'relay/relay'}, timeoutSeconds: 900}, entries: {main: {workspace, tools: {profile: 'full', allow: ['kurumi_promilia']}}}},
    channels: {'kurumi-qq': {enabled: true, httpUrl: peer.httpUrl, wsUrl: peer.wsUrl, httpTokenFile: path.join(root, 'token'), wsTokenFile: path.join(root, 'token'), stateDir: channel,
      mediaRoot: path.join(root, 'media'), testIngress: false, inboundDebounceMs: 0, dailySendLimit: 500, segmentDelayMs: 0}},
    plugins: {allow: names, load: {paths: names.map(id => path.join(repo, 'chatbot/plugins', id))}, entries: {'kurumi-qq': {enabled: true},
      'kurumi-promilia': {enabled: true, config: {cacheRoot: path.join(root, 'public'), planRoot: path.join(root, 'private')}}}, slots: {memory: 'none'}},
    session: {dmScope: 'per-channel-peer'}, cron: {enabled: false}, update: {checkOnStart: false},
    tools: {toolSearch: false, codeMode: false, deny: ['read', 'write', 'edit', 'exec', 'process', 'message', 'sessions_spawn']}, logging: {file: path.join(root, 'runtime.log')},
  }, policy), repo);
  syntheticPersona({repo, root, config, policy, userFile: '# 合成验收用户\n\n默认中文与Asia/Shanghai。没有已观测的游戏账号数据；对话条件仅为试算，不读任何真实用户资料。\n'});
  await start();
  if (suite === 'core' || suite === 'all') await core();
  if (suite === 'catalog' || suite === 'all') await catalog();
  if (suite === 'calculations' || suite === 'all') await calculations();
  if (suite === 'heldout' || suite === 'all') await heldout();
  assert(report.cases.length, 'no registered case selected');
  report.calculationOperations = [...coveredOperations].sort();
  if (suite === 'all') assert.deepEqual(report.calculationOperations, Object.keys(OPERATIONS).sort(), 'incomplete formal calculation operation coverage');
  report.business = rows(); report.passed = true;
} catch (error) {
  report.error = {step, code: error.code, message: String(error.message).slice(0, 6000), stack: error.stack?.slice(0, 3000)};
  scenarioProgress(step ?? 'environment', 'failed', 'check'); process.exitCode = 1;
} finally {
  report.restartCount = restartCount;
  report.gracefulStop = gateway ? await gateway.close() : true;
  if (peer) await peer.close();
  if (model) {model.closeAllConnections(); await new Promise(resolve => model.close(resolve));}
  report.passed &&= report.gracefulStop;
  if (report.passed) fs.rmSync(root, {recursive: true, force: true}); else report.diagnosticsRoot = root;
  report.fixtureRemoved = !fs.existsSync(root);
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  console.log(JSON.stringify({passed: report.passed, cases: report.cases.length, paidRequests: report.paidRequests, evidence: out, error: report.error}));
}
