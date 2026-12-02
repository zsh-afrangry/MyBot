import {matchingEffects, productionRate} from './production.js';
import {linearProgram} from './optimizer.js';

function workAllocation(options, needs) {
  const keys = Object.keys(needs).filter(key => needs[key] > 1e-8 && options.some(row => row.rates[key] > 0));
  if (!keys.length) return {status: 'optimal', jobs: [], fastestWork: 0, work: 0};
  const scale = Math.max(...keys.map(key => needs[key] / Math.max(...options.map(row => row.rates[key] || 0))));
  const matrix = keys.map(key => options.map(row => -(row.rates[key] || 0) * scale / needs[key])), bounds = keys.map(() => -1), minWork = options.map(() => -1);
  const fastest = linearProgram(matrix, bounds, minWork); if (fastest.status !== 'optimal') return {status: fastest.status, jobs: []};
  const waste = options.map(row => keys.reduce((sum, key) => sum + (row.rates[key] || 0) * scale / needs[key], 0));
  const leastWaste = linearProgram(matrix, bounds, waste.map(value => -value));
  if (leastWaste.status !== 'optimal') return {status: `waste-${leastWaste.status}`, jobs: []};
  const wasteBound = waste.reduce((sum, value, i) => sum + value * leastWaste.x[i], 0);
  const tied = linearProgram([...matrix, waste], [...bounds, wasteBound + 1e-8], minWork), selected = tied.status === 'optimal' ? tied : leastWaste;
  const jobs = options.map((row, i) => ({...row, work: selected.x[i] * scale})).filter(row => row.work > 1e-6);
  const correction = Math.max(1, ...keys.map(key => {const amount = jobs.reduce((sum, row) => sum + (row.rates[key] || 0) * row.work, 0); return amount > 0 ? needs[key] / amount : 1;}));
  jobs.forEach(row => {row.work *= correction;});
  return {status: 'optimal', jobs, fastestWork: fastest.x.reduce((a, b) => a + b, 0) * scale, work: jobs.reduce((sum, row) => sum + row.work, 0)};
}
function schedule(jobs, slots, minimum) {
  const queue = jobs.map(row => ({...row})).sort((a, b) => b.work - a.work || a.id.localeCompare(b.id)), initial = queue.splice(0, slots);
  const counts = initial.map(() => 1), limits = initial.map(row => Math.max(1, Math.floor(row.work / minimum)));
  for (let i = initial.length; i < slots; i++) {
    let best = -1;
    for (let j = 0; j < initial.length; j++) if (counts[j] < limits[j] && (best < 0 || initial[j].work / counts[j] > initial[best].work / counts[best])) best = j;
    if (best < 0) break; counts[best]++;
  }
  const free = Array(slots).fill(0), result = []; let used = 0;
  initial.forEach((row, i) => {
    const seconds = row.work / counts[i]; result.push({...row, count: counts[i], seconds, startSeconds: 0});
    for (let j = 0; j < counts[i]; j++) free[used++] = Math.ceil(seconds);
  });
  for (const row of queue) {
    free.sort((a, b) => a - b); let best;
    const limit = Math.min(slots, Math.max(1, Math.floor(row.work / minimum)));
    for (let count = 1; count <= limit; count++) {
      const startSeconds = free[count - 1], seconds = row.work / count, finish = startSeconds + seconds;
      if (!best || finish < best.finish - 1e-8) best = {count, startSeconds, seconds, finish};
    }
    result.push({...row, ...best}); for (let j = 0; j < best.count; j++) free[j] = Math.ceil(best.finish);
  }
  return result.sort((a, b) => a.startSeconds - b.startSeconds || a.id.localeCompare(b.id));
}
export function ranch(model, needs, config = {}, playerLevel = 1) {
  const slots = config.slotMode === 'manual' ? Math.max(0, Math.min(100, Math.floor(Number(config.slots) || 0))) : model.homeLevels.find(row => row.level === Number(config.homeLevel || 1))?.slots || 0;
  const worker = model.caretakers.find(row => row.id === config.caretakerId), working = Boolean(worker) && config.working !== false;
  const score = working ? Math.max(1, Math.min(100, Math.floor(Number(config.score) || worker.minScore))) : 0;
  const talent = model.production.talents.find(row => row.id === config.talentId && row.laborId === '9' && worker?.talentGroups.some(group => group.id === row.groupId && row.level >= group.min && row.level <= group.max));
  const context = {'2033': '53'}, tech = model.technology.filter(row => config.technologyIds?.includes(row.id)), entries = [...(working && talent ? [talent] : []), ...tech.filter(row => row.requiredPlayerLevel <= playerLevel)];
  const profile = model.production.profiles.find(row => row.id === 'ranch'), result = productionRate({...model.production, scores: [...model.production.scores, {id: 0, PastureTimeReduct: 0}]}, score, profile, context, entries);
  const multiplier = result?.timeRatio > 0 && Number.isFinite(result.timeRatio) ? (1 + (result.double || 0)) / result.timeRatio : null;
  const efficiency = {score, working, multiplier, result, worker,
    ignored: entries.filter(row => !matchingEffects(row, context).some(effect => [profile.buffId, '2004'].includes(effect.buffId))).map(({id, name, description, effects}) => ({id, name, description, reason: effects.some(row => ['3005', '3006'].includes(row.buffId)) ? 'counter' : 'not-rate'})),
    locked: tech.filter(row => row.requiredPlayerLevel > playerLevel).map(({id, name, requiredPlayerLevel}) => ({id, name, requiredPlayerLevel}))};
  const hours = Math.max(0, Math.min(24, Number(config.hoursPerDay ?? 24))), rateFactor = multiplier === null ? 0 : multiplier * hours / 24;
  const keys = Object.keys(needs).filter(key => needs[key] > 1e-8), candidates = model.pets.filter(row => row.outputs.some(item => (needs[item.key] || 0) > 0)).map(row => ({...row,
    rates: Object.fromEntries([...new Set(row.outputs.map(item => item.key))].map(key => [key, row.outputs.filter(item => item.key === key).reduce((sum, item) => sum + item.perDay, 0) * rateFactor / 86400]))}));
  const equivalent = new Map();
  for (const row of candidates) {
    const signature = keys.map(key => Number((row.rates[key] || 0).toPrecision(12))).join('|');
    if (equivalent.has(signature)) equivalent.get(signature).members.push(row.id);
    else equivalent.set(signature, {id: row.id, members: [row.id], rates: row.rates});
  }
  const groups = [...equivalent.values()].map(row => ({...row, id: row.members.slice().sort()[0], members: row.members.slice().sort()}));
  const configuration = (config.configuration || []).filter(row => model.pets.some(item => item.id === row.id) && row.count > 0).map(row => ({id: row.id, count: Math.floor(row.count)}));
  const overLimit = config.mode === 'manual' && configuration.reduce((sum, row) => sum + row.count, 0) > slots;
  const notes = [], phases = [], produced = {}; let optimization;
  if (!slots) notes.push('没有可用放牧栏位，无法估算集齐时间。'); if (!hours) notes.push('每日工作时长为0，当前配置不会产出。');
  if (multiplier === null) notes.push('效率达到无法闭合的配置边界，未推断有限产能。');
  if (overLimit) notes.push('指定放牧数量超过可用栏位，未使用超限配置估时。');
  if (slots && rateFactor > 0 && !overLimit) {
    const manual = [...new Set(configuration.map(row => row.id))].map(id => ({id, members: [id], rates: candidates.find(row => row.id === id)?.rates || {}, manualCount: configuration.filter(row => row.id === id).reduce((sum, row) => sum + row.count, 0)}));
    optimization = workAllocation(config.mode === 'manual' ? manual : groups, needs);
    if (optimization.status === 'optimal') {
      const jobs = config.mode === 'manual' ? optimization.jobs.map(row => ({...row, count: row.manualCount, startSeconds: 0, seconds: row.work / row.manualCount}))
        : schedule(optimization.jobs, slots, 60 * Math.max(1, Math.min(1440, Number(config.minBatchMinutes ?? 60))));
      const byStart = new Map();
      for (const job of jobs) {
        const replacement = config.mode === 'manual' ? undefined : config.replacements?.[job.id], id = job.members.includes(replacement) ? replacement : job.id;
        const rates = Object.fromEntries(Object.entries(candidates.find(row => row.id === id).rates).map(([key, rate]) => [key, rate * job.count]));
        const outputs = Object.fromEntries(Object.entries(rates).map(([key, rate]) => [key, rate * job.seconds]));
        const phase = byStart.get(job.startSeconds) ?? {startSeconds: job.startSeconds, seconds: 0, configuration: [], outputs: {}, rates: {}};
        phase.seconds = Math.max(phase.seconds, job.seconds); phase.configuration.push({groupId: job.id, id, count: job.count, alternatives: job.members, seconds: job.seconds});
        for (const [key, value] of Object.entries(outputs)) phase.outputs[key] = (phase.outputs[key] ?? 0) + value;
        for (const [key, value] of Object.entries(rates)) phase.rates[key] = (phase.rates[key] ?? 0) + value;
        byStart.set(job.startSeconds, phase);
      }
      phases.push(...byStart.values()); notes.push('各组按标注时间分别撤下；后续只补入空栏位。候选与同率替换范围以返回为准，实际集齐时间另受排程影响。');
    } else notes.push('联合产物优化未能闭合，保留缺口，不估为已集齐。');
  }
  for (const phase of phases) for (const [key, value] of Object.entries(phase.outputs)) produced[key] = (produced[key] ?? 0) + value;
  const rows = Object.entries(needs).map(([key, quantity]) => {
    let expected = produced[key] || 0; if (Math.abs(expected - quantity) < 1e-7 * Math.max(1, quantity)) expected = quantity;
    let coProductFloor = quantity;
    for (const other of keys) {const relevant = groups.filter(row => row.rates[other] > 0); if (relevant.length) coProductFloor = Math.max(coProductFloor, Math.min(...relevant.map(row => (row.rates[key] || 0) / row.rates[other])) * needs[other]);}
    return {key, quantity, expected, remaining: Math.max(0, quantity - expected), excess: Math.max(0, expected - quantity), coProductFloor};
  });
  return {slots, mode: config.mode || 'auto', hours, efficiency, phases, seconds: Math.max(0, ...phases.map(row => row.startSeconds + row.seconds)), rows,
    unresolved: rows.filter(row => row.remaining > 1e-6 * Math.max(1, row.quantity)), produced, notes,
    optimization: optimization && {status: optimization.status, fastestWork: optimization.fastestWork, work: optimization.work}};
}
