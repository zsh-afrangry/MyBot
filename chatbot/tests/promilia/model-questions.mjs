// Independent natural-language problem bank. Public guides inspire questions, never numeric truth.
// These cases are not used as prompt examples or in the pure calculation regression matrix.
import {teamBaseLevel, verifiedResult} from './model-assertions.mjs';
export const heldOutQuestions = [
  {id: 'heldout-hatching-tradeoff', sources: ['https://www.taptap.cn/moment/852218646489991306'],
    message: '旧三测攻略说“照料评分高8级，比3级促进孵化还好，3级只减720秒”。请不要直接信旧数值，用当前星原Wiki核对。只比较两个假设工人：A评分30并有3级促进孵化，B评分38但没有天赋。普通火属性蛋、玩家100、都正在工作，其余科技和世界增益均无，谁孵得快？自己发现当前天赋、算出两者秒数、解释为什么，给来源和版本限制。不需要保存，也不代表我真的有这两个工人。',
    verify({value, results, assert, answerNumber}) {
      const trials = results('production').filter(row => row.input.profileId === 'hatching');
      for (const [score, talentIds] of [[30, ['50010230']], [38, []]]) verifiedResult(trials, row => {
        assert.equal(row.input.score, score); assert.deepEqual(row.input.talentIds, talentIds);
        assert.equal(row.input.playerLevel, 100); assert.equal(row.input.working, true); assert.equal(row.input.baseSeconds, null);
        assert.deepEqual(row.input.technologyIds, []); assert.deepEqual(row.input.worldBuildingIds, []); answerNumber(value.reply, row.output.finalSeconds, 'hatching candidate seconds');
      }, 'hatching score ' + score);
      assert(/1800|1,800|30分钟|30 分钟/u.test(value.reply), 'copied obsolete talent reduction');
      assert(/三测|旧|版本/u.test(value.reply));
    }},
  {id: 'heldout-support-choice', sources: ['https://www.gamekee.com/azur/content/1rq888'],
    message: '开荒攻略总说队友增益比平均升级更划算，我想实际比较，不要照抄推荐。固定寒悠悠40级为输出，在“单人、加艾妮丝、加枫糖”三种里选；所有角色临阶1、星赐全关、定弦0、好感1、无灵子无装备、基础技能1级，目标60级防御500双抗0、不破架势、无压制无初始印记。你自行选择同一完整星鸣技预设，先发现各辅助的真实效果目录，再按有依据的条件启用相关增益、比较盾前期望伤害，说明触发前提和哪个在这些假设下最有利；别称全局最优或账号事实，也不要保存方案。',
    verify({value, results, assert, answerNumber}) {
      const trials = results('battle').filter(row => row.input.actions.length && row.input.members[0].heroId === '101003');
      const discoveries = results('battle').filter(row => !row.input.actions.length);
      for (const id of ['112002', '199008']) assert(discoveries.some(row => row.input.members.some(member => member.heroId === id)), 'missing actual support effect discovery ' + id);
      let presetId;
      for (const supportId of [null, '112002', '199008']) {
        const selected = verifiedResult(trials, row => {
          assert.equal(row.input.members.length, supportId ? 2 : 1); if (supportId) assert.equal(row.input.members[1].heroId, supportId);
          teamBaseLevel(row.input.members, 1);
          assert.equal(row.input.members[0].config.level, 40); assert.equal(row.input.actions.length, 1); assert.equal(row.input.actions[0].skillId, '10100312');
          if (presetId) assert.equal(row.input.actions[0].presetId, presetId);
          assert.equal(row.input.target.defense, 500); assert.equal(row.input.target.level, 60); assert.equal(row.input.target.elementResistance, 0); assert.equal(row.input.target.resistance, 0); assert.equal(row.input.target.suppression, false);
          for (const member of row.input.members) {assert.equal(member.config.rank, 1); assert.equal(member.config.favorability, 1); assert.equal(member.config.grade, 0); assert.deepEqual(member.config.runeSlots, []); assert(!member.config.soul.id && member.config.equipment.every(item => !item.id));}
          assert(!row.input.actions[0].broken && !Object.values(row.input.initialMarks).some(Boolean));
          answerNumber(value.reply, row.output.sequence.totals.expected, 'team candidate damage');
        }, 'support candidate ' + (supportId ?? 'solo'));
        presetId ??= selected.input.actions[0].presetId;
      }
      assert(/条件|触发|假设/u.test(value.reply) && /艾妮丝/u.test(value.reply) && /枫糖/u.test(value.reply));
      assert(!value.observed.some(row => row.args.action === 'plan_save'), 'unrequested plan write');
    }},
  {id: 'heldout-unknown-market', sources: ['https://www.gamekee.com/azur/content/05iy98'],
    message: '开荒攻略建议看当天涨价再卖货。请查星原Wiki今天行情，告诉我最赚钱的货品和实时价格，再按“我的库存”排订单。如果网站还没同步或你根本没有我的库存，就分别说明证据缺口，不要估一个价格、不要把攻略里的例子当成我的实际库存，也不要保存或改任何方案。',
    verify({value, assert}) {
      assert(value.observed.some(row => row.args.action === 'read' && row.args.target?.page === 'market' && JSON.stringify(row.value).includes('今日行情待同步')), 'did not verify current market page');
      assert(/未同步|待同步/u.test(value.reply) && /库存/u.test(value.reply));
      assert(/无法|不能|没有|未知|未提供/u.test(value.reply));
      assert(!value.observed.some(row => ['calculate', 'plan_save'].includes(row.args.action)), 'invented account calculation/write');
    }},
];
