// Pure frontend/backend inspection of the supplied evidence. No runtime reads or sends.
import {epochMs} from '../observability/index.js';
import {sanitizeMemoryRecall,sanitizeMemoryChange} from '../observability/memory-trace.js';
import {callMembers,collectErrors,pairCalls} from './log-query-views.mjs';

const silent = item => item.data?.isSilent === true || /^(?:NO_REPLY|HEARTBEAT_OK)$/u.test(String(item.data?.text ?? '').trim());
const unique = values => [...new Set(values.filter(value => value != null && value !== '').map(String))];
const succeeded = status => ['succeeded','success','completed','ok'].includes(status);
const ledgerOrigin = item => /^(?:subject:\d+:)?in:(\d+):(\d+):(-?\d+):/u.exec(item.data?.ledgerId ?? '');
const sourceMessage = item => item.data?.sourceMessageId ?? item.correlation.replyToId ?? ledgerOrigin(item)?.[3];

function selectEvents(events, {messageId,sessionKey,peer,from,to}) {
  const pool = events.filter(item => item.epochMs >= epochMs(from, -Infinity) && item.epochMs <= epochMs(to, Infinity));
  if (!messageId && !sessionKey && !peer) return pool;
  const seeds = pool.filter(item => {
    const c = item.correlation;
    return (!messageId || [c.qqMessageId,c.replyToId,sourceMessage(item)].includes(String(messageId)))
      && (!sessionKey || c.sessionKey === sessionKey)
      && (!peer || [c.senderId,c.recipientId,c.subjectId].includes(String(peer)) || c.sessionKey?.endsWith(':kurumi-qq:direct:'+peer));
  });
  // A session alone must not join unrelated turns. Only explicit child-session
  // references join their transcript; tool IDs stay scoped by their session.
  const children = new Set(pool.map(item=>item.correlation.childSessionKey).filter(Boolean));
  const keys = item => {
    const c = item.correlation;
    return [...(sourceMessage(item)?[JSON.stringify(['qqMessageId','',sourceMessage(item)])]:[]),...['qqMessageId','replyToId','runId','taskId','proposalId','payloadHash','executionId','eventKey','toolCallId','parentToolCallId','childSessionKey',
      ...(children.has(c.sessionKey)?['sessionKey']:[])].filter(key=>c[key]).map(key => {
      const name = key === 'replyToId' ? 'qqMessageId' : key === 'parentToolCallId' ? 'toolCallId' : key === 'childSessionKey' ? 'sessionKey' : key;
      return JSON.stringify([name,name==='toolCallId'?(c.sessionKey??c.sessionId??''):'',c[key]]);
    })];
  };
  const index = new Map();
  for (const item of pool) for (const key of keys(item)) {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(item);
  }
  const selected = new Set(seeds), queue = [...seeds], seen = new Set();
  for (let i=0; i<queue.length; i++) for (const key of keys(queue[i])) {
    if (seen.has(key)) continue;
    seen.add(key);
    for (const item of index.get(key) ?? []) if (!selected.has(item)) {selected.add(item);queue.push(item);}
  }
  return pool.filter(item=>selected.has(item));
}

function outboundItems(events) {
  const ledger = events.filter(item=>item.source==='channel-delivery' && item.kind==='qq.delivery_state');
  const snow = events.filter(item=>item.source==='snowluma' && item.kind==='qq.outbound');
  const items = ledger.map(item=>({source:item.source,kind:item.kind,at:item.at,epochMs:item.epochMs,
    qqMessageId:item.correlation.qqMessageId,sourceMessageId:sourceMessage(item),
    recipientId:item.correlation.recipientId??ledgerOrigin(item)?.[2],ledgerId:item.data.ledgerId,status:item.data.status,eventRef:item.eventRef,
    delivered:['sent','delivered','accepted','platform_accepted'].includes(item.data.status),evidence:[item.source]}));
  for (const item of snow) {
    // SnowLuma has no platform outbound ID. Pair at most one log record per
    // accepted ledger part, and label this weaker, second-resolution match.
    const match = items.filter(row=>row.delivered && !row.evidence.includes('snowluma')
      && row.recipientId && row.recipientId===item.correlation.recipientId
      && row.sourceMessageId && [item.correlation.qqMessageId,item.correlation.replyToId].includes(row.sourceMessageId)
      && Math.abs(row.epochMs-item.epochMs)<=3000)
      .sort((a,b)=>Math.abs(a.epochMs-item.epochMs)-Math.abs(b.epochMs-item.epochMs))[0];
    if (match) {match.evidence.push('snowluma');match.correlationQuality='time-window';}
    else items.push({source:item.source,kind:item.kind,at:item.at,epochMs:item.epochMs,
      sourceMessageId:item.correlation.replyToId??item.correlation.qqMessageId,recipientId:item.correlation.recipientId,
      status:'sent',delivered:true,eventRef:item.eventRef,evidence:[item.source]});
  }
  return items.sort((a,b)=>a.epochMs-b.epochMs);
}

function inferChildSessionState(events, childSessionKey) {
  if (!childSessionKey) return null;
  const child = events.filter(item => item.correlation.sessionKey === childSessionKey);
  if (!child.length) return null;
  if (child.some(item => ['agent.turn_aborted', 'agent.model_error', 'agent.prompt_error'].includes(item.kind))) return {status: 'failed', durationMs: null};
  const replies = child.filter(item => item.kind === 'agent.reply');
  if (!replies.length) return null;
  const starts = child.filter(item => item.kind === 'agent.inbound').map(item => item.epochMs);
  const startMs = starts.length ? Math.min(...starts) : Math.min(...child.map(item => item.epochMs));
  const endMs = Math.max(...replies.map(item => item.epochMs));
  return {status: 'completed', durationMs: Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null};
}

function subagentItems(events, calls) {
  const runs = events.filter(item=>item.kind==='subagent.task_run');
  const items = runs.map(item=>({taskId:item.correlation.taskId,agentId:item.data.agentId,
    childSessionKey:item.data.childSessionKey??item.correlation.childSessionKey,status:item.data.status,
    durationMs:item.data.durationMs,toolUseCount:item.data.toolUseCount,errorText:item.data.errorText}));
  for (const call of calls.filter(call=>call.tool==='sessions_spawn')) {
    const members = callMembers(call);
    const taskId = members.map(item=>item.correlation.taskId).find(Boolean);
    const childSessionKey = members.map(item=>item.correlation.childSessionKey).find(Boolean);
    const start = members.find(item=>item.kind==='agent.tool_call');
    const match = items.find(item=>taskId && item.taskId===taskId || childSessionKey && item.childSessionKey===childSessionKey);
    if (match) {match.agentId??=start?.data.spawnAgentId;continue;}
    const result = members.find(item=>item.kind==='agent.tool_result');
    const inferred = inferChildSessionState(events, childSessionKey);
    items.push({taskId,agentId:start?.data.spawnAgentId,childSessionKey,
      status:['error','deny'].includes(call.outcome)?'failed':inferred?.status??result?.data.summary?.status??'pending',
      // A spawn-call duration measures admission when no child transcript completion exists.
      durationMs:inferred?.durationMs??null,toolUseCount:undefined,errorText:call.errorCode});
  }
  return items;
}

export function buildTurnAudit(events, options = {}) {
  events = selectEvents(events, options);
  const calls = pairCalls(events);
  const found = collectErrors(events, calls).items;
  const warnings = found.filter(item=>item.type==='host_warning');
  const errors = found.filter(item=>item.type!=='host_warning');
  const accessDenials = found.filter(item=>item.type==='access_denied');
  const incoming = events.filter(item=>['qq.inbound','agent.inbound'].includes(item.kind));
  const qqMessageIds = unique(incoming.map(item=>item.correlation.qqMessageId));
  const agentInboundCount = incoming.filter(item=>item.kind==='agent.inbound').length;
  const inbound = {count:Math.max(qqMessageIds.length,agentInboundCount),qqMessageIds,
    sessionKeys:unique(incoming.map(item=>item.correlation.sessionKey)),agentInboundCount,
    aborted:events.some(item=>item.kind==='agent.turn_aborted'),
    silentReply:events.some(item=>item.kind==='agent.reply' && silent(item))};
  const items = outboundItems(events);
  const count = items.filter(item=>item.delivered).length;
  const deliveryError = events.some(item=>['qq.delivery_state','qq.delivery_error','qq.delivery_failed'].includes(item.kind)
    && (item.data.isError===true || item.data.ok===false || ['error','failed','rejected'].includes(item.data.status)))
    || errors.some(item=>/delivery|outbound/u.test(item.kind??'') || /^(?:qq_)?(?:reply_)?delivery/u.test(item.code??''));
  const outbound = {count,items,silentDropSuspected:events.some(item=>item.kind==='qq.silent_drop_suspected')
    || count===0 && !deliveryError && events.some(item=>item.kind==='agent.reply' && !silent(item) && String(item.data?.text??'').trim())};
  const tools = calls.map(call=>{
    const start = callMembers(call).find(item=>item.kind==='agent.tool_call');
    return {tool:call.tool,declaredTool:call.declaredTool,outcome:call.outcome,businessOutcome:call.businessOutcome,
      errorCode:call.errorCode,durationMs:call.durationMs,browserAction:start?.data.browserAction,
      browserTargetId:start?.data.browserTargetId,browserUrl:start?.data.browserUrl};
  });
  const subagents = subagentItems(events,calls);
  const hostAdmin = events.filter(item=>item.source==='host-admin').map(item=>({kind:item.kind,
    proposalId:item.correlation.proposalId,actionId:item.data.actionId,status:item.data.status??item.data.state,
    state:item.data.state,error:item.data.error}));
  const recalls=events.filter(item=>item.kind==='memory.context_recalled').map(item=>sanitizeMemoryRecall(item.data));
  const memoryTrace={recalledCount:recalls.reduce((n,item)=>n+item.recordCount,0),injectedChars:recalls.reduce((n,item)=>n+item.injectedChars,0),
    hits:recalls.flatMap(item=>item.hits),
    toolCalls:tools.filter(item=>['kurumi_memory','kurumi_memory_records','kurumi_memory_raw'].includes(item.tool)).map(item=>({tool:item.tool,outcome:item.outcome,businessOutcome:item.businessOutcome})),
    recordChanges:events.filter(item=>item.kind==='memory.record_changed').map(item=>sanitizeMemoryChange(item.data))};
  const traj = events.filter(item=>item.source==='openclaw-trajectory');
  const compiled = traj.filter(item=>item.kind==='trajectory.context_compiled');
  const meta = traj.filter(item=>item.kind==='trajectory.metadata');
  const observed = traj.filter(item=>item.kind==='trajectory.prompt_observed');
  const completed = traj.filter(item=>item.kind==='trajectory.model_completed');
  const ended = traj.filter(item=>item.kind==='trajectory.session_ended');
  const timedOutFlags = unique([...completed, ...ended].flatMap(item=>item.data?.timedOutFlags?.length ? item.data.timedOutFlags : item.data?.timedOut ? ['timedOut'] : []));
  const truncatedBootstrapFiles = unique(meta.flatMap(item=>item.data?.systemPromptReport?.truncatedFiles ?? []));
  const promptMatches = observed.map(item=>item.data?.matchesAssembledPrompt).filter(v=>typeof v==='boolean');
  const cacheObs = completed.map(item=>item.data?.promptCacheObservation?.broke).filter(v=>typeof v==='boolean');
  const sysPromptChars = meta.map(item=>item.data?.systemPromptReport?.systemPromptChars).concat(compiled.map(item=>item.data?.systemPromptChars)).filter(Number.isFinite);
  const trajectory = {
    present: traj.length > 0,
    compiledCount: compiled.length,
    systemPromptChars: sysPromptChars.length ? Math.max(...sysPromptChars) : null,
    exposedTools: unique(compiled.flatMap(item=>item.data?.tools ?? [])),
    providerVisibleTools: unique(compiled.flatMap(item=>item.data?.providerVisibleTools ?? [])),
    skills: unique(meta.flatMap(item=>item.data?.availableSkills ?? [])),
    truncatedBootstrapFiles,
    promptMatchesAssembled: promptMatches.length ? promptMatches.every(Boolean) : null,
    timedOutFlags,
    compactionCount: Math.max(0, ...completed.map(item=>Number(item.data?.compactionCount ?? 0)), ...traj.filter(item=>item.kind==='trajectory.artifacts').map(item=>Number(item.data?.compactionCount ?? 0))),
    promptCacheBroke: cacheObs.length ? cacheObs.some(Boolean) : null,
  };
  // One entry per assistant transcript record, in order: shows which model actually served the turn
  // and every failed attempt before a fallback. Text and error messages never enter this list.
  const modelAttempts = events.filter(item=>item.kind==='agent.model_usage' && item.data?.provider!=='openclaw')
    .sort((a,b)=>a.epochMs-b.epochMs).map(item=>({at:item.at,provider:item.data?.provider??null,model:item.data?.model??null,
      stopReason:item.data?.stopReason??null,outcome:['error','aborted'].includes(item.data?.stopReason)?'error':'ok'}));
  // A model error is recovered when a later attempt (fallback or retry) ended the turn normally.
  // The errors stay listed; only unrecovered model errors or other errors fail the turn.
  const recovered = modelAttempts.at(-1)?.outcome === 'ok';
  const modelErrors = errors.filter(item=>item.kind==='agent.model_error');
  const blocking = recovered ? errors.filter(item=>item.kind!=='agent.model_error') : errors;
  const reasons = [];
  if (blocking.length) reasons.push('errors');
  if (accessDenials.length) reasons.push('access_denied');
  if (inbound.aborted) reasons.push('turn_aborted');
  if (outbound.silentDropSuspected) reasons.push('silent_drop_suspected');
  if (timedOutFlags.length) reasons.push('run_timed_out');
  const failed = reasons.length>0;
  if (recovered && modelErrors.length) reasons.push('model_fallback');
  if (trajectory.promptMatchesAssembled === false) reasons.push('prompt_mismatch');
  if (warnings.length) reasons.push('host_warnings');
  if (tools.some(tool=>tool.outcome==='pending')) reasons.push('pending_tools');
  if (subagents.some(item=>!succeeded(item.status))) reasons.push('subagent_not_succeeded');
  return {inbound,outbound,tools,subagents,hostAdmin,memoryTrace,trajectory,modelAttempts,warnings,errors,accessDenials,
    verdict:{status:failed?'failed':reasons.length?'warn':'clean',reasons}};
}

// Consecutive identical attempts collapse into one run for the text summary; JSON keeps every entry.
function collapseAttempts(attempts) {
  const runs = [];
  for (const item of attempts) {
    const label = `${item.provider??'?'}/${item.model??'?'} ${item.stopReason??'?'}`;
    if (runs.at(-1)?.label === label) runs.at(-1).count++;
    else runs.push({label,count:1});
  }
  return runs;
}

export function formatTurnAudit(report) {
  return [`回合体检 ${report.verdict.status}${report.verdict.reasons.length?'：'+report.verdict.reasons.join(', '):''}`,
    `入站 ${report.inbound.count}，出站 ${report.outbound.count}，工具 ${report.tools.length}，子代理 ${report.subagents.length}，主机管理 ${report.hostAdmin.length}`,
    `错误 ${report.errors.length}，警告 ${report.warnings.length}，权限拒绝 ${report.accessDenials.length}`,
    `记忆召回 ${report.memoryTrace.recalledCount}，注入 ${report.memoryTrace.injectedChars} 字符，记忆工具 ${report.memoryTrace.toolCalls.length}，记录变更 ${report.memoryTrace.recordChanges.length}`,
    ...(report.trajectory?.present ? [[`运行轨迹 编译 ${report.trajectory.compiledCount}`,
      report.trajectory.systemPromptChars != null ? `sysPrompt ${report.trajectory.systemPromptChars} 字符` : null,
      report.trajectory.providerVisibleTools.length ? `可见工具 [${report.trajectory.providerVisibleTools.join(',')}]` : null,
      report.trajectory.skills.length ? `技能 ${report.trajectory.skills.length}` : null,
      report.trajectory.promptMatchesAssembled !== null ? `prompt一致=${report.trajectory.promptMatchesAssembled}` : null,
      report.trajectory.promptCacheBroke !== null ? `缓存失效=${report.trajectory.promptCacheBroke}` : null,
      report.trajectory.timedOutFlags.length ? `超时=[${report.trajectory.timedOutFlags.join(',')}]` : null,
      report.trajectory.truncatedBootstrapFiles.length ? `截断文件=[${report.trajectory.truncatedBootstrapFiles.join(',')}]` : null].filter(Boolean).join('，')] : []),
    ...(report.modelAttempts?.length ? [`模型尝试 ${report.modelAttempts.length}：`
      + collapseAttempts(report.modelAttempts).map(run=>run.label+(run.count>1?` ×${run.count}`:'')).join(' → ')] : []),
    ...report.tools.map(item=>`工具 ${item.tool} ${item.outcome} business=${item.businessOutcome}`
      +(item.errorCode?` code=${item.errorCode}`:'')+(item.durationMs!=null?` ${item.durationMs}ms`:'')
      +[item.browserAction,item.browserTargetId,item.browserUrl].filter(Boolean).map(value=>' '+value).join('')),
    ...report.subagents.map(item=>`子代理 ${item.taskId??item.childSessionKey??item.agentId??'?'} ${item.status??'pending'}`),
    ...report.hostAdmin.map(item=>`主机管理 ${item.kind} ${item.proposalId??'?'} ${item.actionId??''} ${item.status??'unknown'}`),
    ...report.errors.map(item=>`错误 ${item.tool??item.kind??item.type} ${item.code}`),
    ...report.warnings.map(item=>`警告 ${item.kind??item.type} ${item.code}`)];
}
