// Synthetic databases, logs and real read-only CLI processes. No live runtime or services.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {attachTurnCorrelation,buildTurnAudit,collectEvents,filterEvents,readHostAdminDatabase,renderQuery,runCli} from '../../packages/log-query/index.js';
import {formatTurnAudit} from '../../packages/log-query/turn-audit.js';
import {collectErrors} from '../../packages/log-query/log-query-views.mjs';
import {normalizeTraceEvent} from '../../packages/observability/index.js';

const T0=Date.parse('2026-12-03T09:00:00Z'),PEER='900001',BOT='900002';
const KEY='agent:main:kurumi-qq:direct:'+PEER,CHILD='agent:worker:subagent:child';
const sources=['host-admin','cron-runs','openclaw-session','trace-events','channel-delivery','snowluma','openclaw-runtime'];
const iso=n=>new Date(T0+n).toISOString();
const cli=fileURLToPath(new URL('../../scripts/log-query.mjs',import.meta.url));
async function execute(args) {
 // Regular files also work on hosts that restrict child-process stdio pipes.
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-turn-cli-'));
 const out=path.join(dir,'stdout'),err=path.join(dir,'stderr');
 const stdout=fs.openSync(out,'w'),stderr=fs.openSync(err,'w');
 try{
  const child=spawn(process.execPath,args,{stdio:['ignore',stdout,stderr]});
  const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  assert.equal(code,0,fs.readFileSync(err,'utf8'));
  return {stdout:fs.readFileSync(out,'utf8')};
 }finally{fs.closeSync(stdout);fs.closeSync(stderr);fs.rmSync(dir,{recursive:true,force:true});}
}
function database(root,relative,schema,fill=()=>{}) {
 const file=path.join(root,relative);fs.mkdirSync(path.dirname(file),{recursive:true});
 const db=new DatabaseSync(file);try{db.exec(schema);fill(db);}finally{db.close();}return file;
}
const actionSchema=`CREATE TABLE host_admin_actions(id TEXT,owner_qq TEXT,action_id TEXT,plan TEXT,state TEXT,created_at INTEGER,updated_at INTEGER,after_state TEXT,exec_result TEXT,error TEXT);
 CREATE TABLE confirmation_proposals(proposal_id TEXT,domain TEXT,action_kind TEXT,subject_id TEXT,payload_hash TEXT,scope_json TEXT,status TEXT,created_at_utc INTEGER,expires_at_utc INTEGER,updated_at_utc INTEGER);
 CREATE TABLE approval_grants(grant_id TEXT,proposal_id TEXT,domain TEXT,subject_id TEXT,payload_hash TEXT,scope_json TEXT,confirmation_message_id TEXT,issued_at_utc INTEGER,consumed_at_utc INTEGER,status TEXT,consumption_result TEXT);`;
function fixture(t,{silentDrop=false,warning=false,toolError=false,deny=false,subagentStatus='succeeded',delivered=true}={}) {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-turn-audit-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const seconds=T0/1000;
 const host=database(root,'state/host-admin/actions.sqlite',actionSchema,db=>{
  db.prepare('INSERT INTO host_admin_actions VALUES(?,?,?,?,?,?,?,?,?,?)').run('proposal-1',PEER,'service.inspect',JSON.stringify({target:'fixture',apiKey:'PRIVATE_KEY'}),'succeeded',seconds-1,seconds,'{}',JSON.stringify({ok:true}),null);
  db.prepare('INSERT INTO confirmation_proposals VALUES(?,?,?,?,?,?,?,?,?,?)').run('proposal-1','host-admin','inspect','owner','hash-1','{}','committed',seconds-1,seconds+60,seconds);
  db.prepare('INSERT INTO approval_grants VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('grant-1','proposal-1','host-admin','owner','hash-1','{}','101',seconds-1,seconds,'consumed','done');
 });
 const tasks=database(root,'state/openclaw.sqlite',`CREATE TABLE task_runs(task_id TEXT,run_id TEXT,runtime TEXT,task_kind TEXT,agent_id TEXT,requester_agent_id TEXT,requester_session_key TEXT,child_session_key TEXT,label TEXT,status TEXT,error TEXT,tool_use_count INTEGER,last_tool_name TEXT,started_at INTEGER,ended_at INTEGER,last_event_at INTEGER,created_at INTEGER,source_id TEXT,detail_json TEXT);`,db=>{
  db.prepare('INSERT INTO task_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('child-task','child-run','subagent','agent','worker','main',KEY,CHILD,'fixture task',subagentStatus,null,3,'browser',T0+30,T0+70,T0+70,T0+30,null,'{}');
 });
 const session=database(root,'agents/main/agent/openclaw-agent.sqlite',`CREATE TABLE session_windows(session_id TEXT,session_key TEXT,created_at INTEGER,updated_at INTEGER,channel TEXT,account_id TEXT,chat_type TEXT,primary_conversation_id TEXT);
  CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,event_json TEXT,event_zstd BLOB,created_at INTEGER);`,db=>{
  db.prepare('INSERT INTO session_windows VALUES(?,?,?,?,?,?,?,?)').run('session-1',KEY,T0-1000,T0+1000,'kurumi-qq','default','direct','fixture');
  const call=(id,name,args)=>({role:'assistant',content:[{type:'toolCall',id,name,arguments:args}],__openclaw:{runId:'parent-run'}});
  const result=(id,name,value,details={},isError=false)=>({role:'toolResult',toolCallId:id,toolName:name,isError,content:[{type:'text',text:JSON.stringify(value)}],details,__openclaw:{runId:'parent-run'}});
  const records=[
   {role:'user',content:[{type:'text',text:'fixture request'}]},
   call('browser-call','browser',{action:'navigate',targetId:'tab-1',url:'https://user:pass@example.test/path?token=PRIVATE_QUERY#PRIVATE_HASH'}),
   result('browser-call','browser',toolError?{ok:false,code:'browser_failed'}:{ok:true},{},toolError),
   call('spawn-call','sessions_spawn',{agentId:'worker',label:'fixture child',mode:'run'}),
   result('spawn-call','sessions_spawn',{status:'accepted',taskId:'child-task',childSessionKey:CHILD,runId:'child-run',proposalId:'proposal-1'}),
   {role:'assistant',content:[{type:'text',text:'fixture reply'}],__openclaw:{runId:'parent-run'}},
  ];
  records.forEach((message,i)=>db.prepare('INSERT INTO transcript_events VALUES(?,?,?,?,?)').run('session-1',i+1,JSON.stringify({type:'message',timestamp:iso(i*10),message}),null,T0+i*10));
 });
 const channel=database(root,'channel/channel.sqlite',`CREATE TABLE outbound(id TEXT,status TEXT,message_id TEXT,at INTEGER);CREATE TABLE inbound(id TEXT,status TEXT,at INTEGER);`,db=>{
  db.prepare('INSERT INTO inbound VALUES(?,?,?)').run(`${BOT}:${PEER}:101`,'completed',T0);
  if(delivered)db.prepare('INSERT INTO outbound VALUES(?,?,?,?)').run(`in:${BOT}:${PEER}:101:0:0`,'sent','201',T0+55);
 });
 const trace=[];
 if(silentDrop)trace.push({at:iso(90),source:'trace-events',kind:'qq.silent_drop_suspected',correlation:{qqMessageId:'101',sessionKey:KEY,senderId:PEER},data:{level:'warn',status:'failed',code:'qq_silent_drop_suspected'}});
 if(deny)trace.push({at:iso(15),source:'access-control',kind:'access.tool',correlation:{sessionKey:KEY,toolCallId:'browser-call',qqMessageId:'101'},data:{tool:'browser',decision:'deny',code:'access_denied'}});
 fs.writeFileSync(path.join(root,'channel/trace-events.jsonl'),trace.map(JSON.stringify).join('\n'));
 const snow=path.join(root,'runtime/logs');fs.mkdirSync(snow,{recursive:true});
 fs.writeFileSync(path.join(snow,'snowluma-2026-12-03.log'),`17:00:00 INFO [Event] 私聊 [fixture(${PEER})] : ID:101 fixture request\n`
  +(delivered?`17:00:00 INFO [OneBot] 私聊 ${PEER} | 发送：fixture reply\n`:''));
 fs.writeFileSync(path.join(root,'runtime.log'),warning?JSON.stringify({time:iso(65),'0':'{"subsystem":"fixture"}','1':'host needs inspection',_meta:{logLevelName:'WARN'}})+'\n':'');
 const options={runtimeRoot:root,snowlumaRoot:root,sources,from:T0-1000,to:T0+1000};
 return {root,host,tasks,session,channel,options,events:()=>collectEvents(options)};
}
async function cliAudit(f,extra=[]) {
 const result=await execute([cli,'--runtime-root',f.root,'--snowluma-root',f.root,
  '--from',iso(-1000),'--to',iso(1000),'--turn-audit','--message-id','101','--json',...extra]);
 return JSON.parse(result.stdout);
}

test('host-admin reads seconds, confirmation identities and expanded redacted facts without modifying sources',t=>{
 const f=fixture(t),before=fs.readFileSync(f.host),events=f.events();
 const host=events.filter(e=>e.source==='host-admin');assert.equal(host.length,3);
 assert(host.every(e=>e.epochMs===T0));
 const action=host.find(e=>e.kind==='host_admin.action');
 assert.equal(action.correlation.proposalId,'proposal-1');assert.equal(action.correlation.senderId,PEER);
 assert.equal(action.data.actionId,'service.inspect');assert.equal(action.data.state,'succeeded');assert.equal(action.data.plan,undefined);
 const grant=host.find(e=>e.kind==='host_admin.grant');assert.equal(grant.correlation.qqMessageId,'101');assert.equal(grant.correlation.payloadHash,'hash-1');
 for(const expansion of [{expand:true},{fullContent:true}]){
  const rows=readHostAdminDatabase(f.host,T0-1,T0+1,expansion),expanded=rows.find(e=>e.kind==='host_admin.action');
  assert.deepEqual(expanded.data.plan,{target:'fixture',apiKey:'[REDACTED]'});assert.deepEqual(expanded.data.execResult,{ok:true});
 }
 assert.deepEqual(fs.readFileSync(f.host),before);
 assert.deepEqual(readHostAdminDatabase(f.host,T0+1,T0+1000),[]);
 assert.equal(events.sourceStatus.find(s=>s.source==='host-admin').status,'available');
});
test('missing host-admin tables and sources are guarded; failed actions surface even with only an error',t=>{
 const f=fixture(t),empty=database(f.root,'empty.sqlite','CREATE TABLE unrelated(id TEXT)');
 assert.deepEqual(readHostAdminDatabase(empty,0,T0+1000),[]);
 assert.deepEqual(readHostAdminDatabase(path.join(f.root,'missing.sqlite'),0,T0+1000),[]);
 for(const [state,error] of [['failed',null],['succeeded','Bearer fixture-secret base64://QUJD']]){
  const db=new DatabaseSync(f.host);try{db.prepare('UPDATE host_admin_actions SET state=?,error=?').run(state,error);}finally{db.close();}
  const events=f.events(),action=events.find(e=>e.kind==='host_admin.action');
  assert.equal(action.data.status,'failed');assert(collectErrors(events).items.some(e=>e.code==='host_admin_action_failed'));
  assert.equal(buildTurnAudit(events).verdict.status,'failed');
  assert(!JSON.stringify(action).includes('fixture-secret'));assert(!JSON.stringify(action).includes('QUJD'));
 }
});
test('browser and spawn metadata link subagent execution; ledger and SnowLuma evidence merge once',t=>{
 const f=fixture(t),before=[f.tasks,f.session,f.channel].map(file=>fs.readFileSync(file)),events=f.events();
 const browser=events.find(e=>e.kind==='agent.tool_call'&&e.data.tool==='browser');
 assert.equal(browser.data.browserAction,'navigate');assert.equal(browser.data.browserTargetId,'tab-1');
 assert.equal(browser.data.browserUrl,'https://example.test/path');assert(!browser.data.browserUrl.includes('PRIVATE_'));
 const spawn=events.find(e=>e.kind==='agent.tool_call'&&e.data.tool==='sessions_spawn');
 assert.equal(spawn.data.spawnAgentId,'worker');assert.equal(spawn.data.spawnLabel,'fixture child');assert.equal(spawn.data.spawnMode,'run');
 assert.equal(spawn.correlation.taskId,'child-task');assert.equal(spawn.correlation.childSessionKey,CHILD);
 const spawned=events.find(e=>e.kind==='agent.tool_result'&&e.data.tool==='sessions_spawn');
 assert.equal(spawned.correlation.childSessionKey,CHILD);assert.equal(spawned.correlation.taskId,'child-task');
 const child=events.find(e=>e.kind==='subagent.task_run');assert.equal(child.source,'cron-runs');
 assert.equal(child.correlation.taskId,'child-task');assert.equal(child.correlation.sessionKey,KEY);
 assert.equal(child.data.durationMs,40);assert.equal(child.data.toolUseCount,3);assert.equal(child.data.historicalRecord,true);
 const selected=filterEvents(events,{messageId:'101'});assert(selected.includes(child));
 const report=buildTurnAudit(events,{messageId:'101',sessionKey:KEY,peer:PEER,from:T0-1000,to:T0+1000});
 assert.deepEqual(report.verdict,{status:'clean',reasons:[]});assert.equal(report.inbound.count,1);assert.equal(report.inbound.agentInboundCount,1);
 assert.deepEqual(report.inbound.qqMessageIds,['101']);assert.deepEqual(report.inbound.sessionKeys,[KEY]);
 assert.equal(report.outbound.count,1);assert.equal(report.outbound.items.length,1);
 assert.deepEqual(report.outbound.items[0].evidence,['channel-delivery','snowluma']);assert.equal(report.outbound.silentDropSuspected,false);
 assert.equal(report.tools.length,2);assert.equal(report.tools[0].browserUrl,'https://example.test/path');assert.equal(report.tools[0].durationMs,10);
 assert.deepEqual(report.subagents,[{taskId:'child-task',agentId:'worker',childSessionKey:CHILD,status:'succeeded',durationMs:40,toolUseCount:3,errorText:undefined}]);
 assert.equal(report.hostAdmin.length,3);assert.match(formatTurnAudit(report)[0],/clean/);
 [f.tasks,f.session,f.channel].forEach((file,i)=>assert.deepEqual(fs.readFileSync(file),before[i]));
});
test('wrapped browser metadata and detail-only spawn IDs retain child calls without joining reused IDs in another session',t=>{
 const f=fixture(t),db=new DatabaseSync(f.session);
 try{
  const wrapped={role:'assistant',content:[{type:'toolCall',id:'browser-call',name:'tool_call',arguments:{id:'openclaw:core:browser',
   args:JSON.stringify({action:'navigate',label:'tab-label',url:'https://user:pass@example.test/wrapped?token=PRIVATE_QUERY#PRIVATE_HASH'})}}],__openclaw:{runId:'parent-run'}};
  db.prepare('UPDATE transcript_events SET event_json=? WHERE seq=2').run(JSON.stringify({timestamp:iso(10),message:wrapped}));
  const spawnResult={role:'toolResult',toolCallId:'spawn-call',toolName:'sessions_spawn',content:[{type:'text',text:'accepted'}],
   details:{status:'accepted',taskId:'child-task',childSessionKey:CHILD},__openclaw:{runId:'parent-run'}};
  db.prepare('UPDATE transcript_events SET event_json=? WHERE seq=5').run(JSON.stringify({timestamp:iso(40),message:spawnResult}));
  for(const [id,key,run] of [['child-session',CHILD,'child-run'],['unrelated-session','agent:worker:subagent:unrelated','unrelated-run']]){
   db.prepare('INSERT INTO session_windows VALUES(?,?,?,?,?,?,?,?)').run(id,key,T0-1000,T0+1000,'subagent','default','direct',id);
   const records=[{role:'assistant',content:[{type:'toolCall',id:'browser-call',name:'browser',arguments:{action:'snapshot',label:'child-tab',url:'invalid url'}}],__openclaw:{runId:run}},
    {role:'toolResult',toolCallId:'browser-call',toolName:'browser',isError:id==='unrelated-session',content:[{type:'text',text:'{}'}],__openclaw:{runId:run}}];
   records.forEach((message,i)=>db.prepare('INSERT INTO transcript_events VALUES(?,?,?,?,?)').run(id,i+1,JSON.stringify({timestamp:iso(75+i),message}),null,T0+75+i));
  }
 }finally{db.close();}
 const events=f.events(),selected=filterEvents(events,{messageId:'101'});
 assert(selected.some(e=>e.correlation.sessionKey===CHILD));
 assert(!selected.some(e=>e.correlation.sessionKey==='agent:worker:subagent:unrelated'));
 for(const report of [buildTurnAudit(events,{messageId:'101'}),renderQuery(events,{...f.options,messageId:'101',turnAudit:true}).json]){
  assert.equal(report.verdict.status,'clean');assert.equal(report.tools.length,3);
  const browser=report.tools.find(tool=>tool.declaredTool==='tool_call');
  assert.equal(browser.browserAction,'navigate');assert.equal(browser.browserTargetId,'tab-label');assert.equal(browser.browserUrl,'https://example.test/wrapped');
  const child=report.tools.find(tool=>tool.browserAction==='snapshot');assert.equal(child.outcome,'ok');assert.equal(child.browserTargetId,'child-tab');assert.equal(child.browserUrl,undefined);
 }
 const spawn=events.find(e=>e.kind==='agent.tool_call'&&e.data.tool==='sessions_spawn');
 assert.equal(spawn.correlation.taskId,'child-task');assert.equal(spawn.correlation.childSessionKey,CHILD);
});
test('non-cron task runtimes preserve diagnostics and do not become Cron records',t=>{
 const f=fixture(t);
 for(const runtime of ['subagent','acp','background']){
  const db=new DatabaseSync(f.tasks);
  try{db.prepare('UPDATE task_runs SET runtime=?,label=?,error=?').run(runtime,'label '.repeat(30),'failed Bearer fixture-secret');}finally{db.close();}
  const runs=f.events().filter(e=>e.source==='cron-runs');assert.equal(runs.length,1);
  assert.equal(runs[0].kind,'subagent.task_run');assert.equal(runs[0].data.runtime,runtime);
  assert.equal(runs[0].data.label.length,80);assert.equal(runs[0].data.errorText,'failed Bearer [REDACTED]');
 }
});
test('ledger-only evidence remains selectable by its inbound message ID',t=>{
 const f=fixture(t),ledger=f.events().filter(e=>e.source==='channel-delivery');
 const rendered=renderQuery(ledger,{...f.options,messageId:'101',turnAudit:true}).json;
 assert.equal(rendered.outbound.count,1);assert.equal(rendered.verdict.status,'clean');
 const raw=normalizeTraceEvent({at:T0,source:'channel-delivery',kind:'qq.delivery_state',
  data:{ledgerId:`subject:${PEER}:in:${BOT}:${PEER}:101:0:0`,status:'sent'}});
 const report=buildTurnAudit([raw],{messageId:'101'});assert.equal(report.outbound.count,1);
 assert.equal(report.outbound.items[0].sourceMessageId,'101');assert.equal(report.outbound.items[0].recipientId,PEER);
});
test('no-text turn audits keep the verdict and technical facts while omitting backend messages and browser URLs',async t=>{
 const f=fixture(t),host=new DatabaseSync(f.host),tasks=new DatabaseSync(f.tasks);
 try{
  host.prepare('UPDATE host_admin_actions SET state=?,error=?').run('failed','PRIVATE_ADMIN_ERROR');
  tasks.prepare('UPDATE task_runs SET status=?,error=?').run('failed','PRIVATE_SUBAGENT_ERROR');
 }finally{host.close();tasks.close();}
 const events=f.events();
 for(const result of [renderQuery(events,{...f.options,messageId:'101',turnAudit:true,noText:true}).json,await cliAudit(f,['--no-text'])]){
  assert.equal(result.noText,true);assert.equal(result.verdict.status,'failed');assert(result.verdict.reasons.includes('errors'));
  assert.equal(result.inbound.count,1);assert.equal(result.outbound.count,1);assert.equal(result.tools[0].browserAction,'navigate');
  assert.equal(result.tools[0].browserTargetId,'tab-1');assert.equal(result.subagents[0].toolUseCount,3);assert.equal(result.hostAdmin[0].actionId,'service.inspect');
  for(const text of ['PRIVATE_ADMIN_ERROR','PRIVATE_SUBAGENT_ERROR','PRIVATE_QUERY','PRIVATE_HASH','example.test','fixture request','fixture reply'])assert(!JSON.stringify(result).includes(text));
 }
});
for(const [name,settings,expected,reason] of [
 ['clean',{},'clean',null],
 ['runtime warning',{warning:true},'warn','host_warnings'],
 ['unfinished subagent',{subagentStatus:'running'},'warn','subagent_not_succeeded'],
 ['silent drop',{silentDrop:true,delivered:false},'failed','silent_drop_suspected'],
 ['tool error',{toolError:true},'failed','errors'],
 ['access denial',{deny:true},'failed','access_denied'],
])test(`The pure view and actual --turn-audit --json agree on ${name}`,async t=>{
 const f=fixture(t,settings),events=f.events(),report=buildTurnAudit(events,{messageId:'101'});
 const rendered=renderQuery(events,{...f.options,messageId:'101',turnAudit:true}).json;
 const command=await cliAudit(f);
 for(const result of [report,rendered,command]){
  assert.equal(result.verdict.status,expected);if(reason)assert(result.verdict.reasons.includes(reason));
 }
 assert.equal(command.view,'turn-audit');assert.equal(command.outbound.count,settings.delivered===false?0:1);
 if(settings.silentDrop){
  const found=collectErrors(events);assert.equal(found.counts.qq_silent_drop_suspected,1);
  assert.equal(found.items.find(e=>e.code==='qq_silent_drop_suspected').type,'host_warning');
  for(const view of [{errors:true},{overview:true}])assert.equal(renderQuery(events,{...f.options,...view}).json.counts.qq_silent_drop_suspected,1);
 }
 if(settings.warning){assert.equal(command.warnings.length,1);assert.equal(command.errors.length,0);}
 if(settings.deny)assert.equal(command.accessDenials.length,1);
});

const event=(kind,n,data={},correlation={},source='openclaw-session')=>normalizeTraceEvent({at:T0+n,source,kind,correlation:{sessionKey:KEY,qqMessageId:'101',runId:'parent-run',...correlation},data});
test('inferred silent drops exclude explicit silent replies and actual delivery errors',()=>{
 const inbound=event('agent.inbound',0,{text:'request'});
 for(const text of ['NO_REPLY',' HEARTBEAT_OK ']){
  const report=buildTurnAudit([inbound,event('agent.reply',10,{text})]);
  assert.equal(report.inbound.silentReply,true);assert.equal(report.outbound.silentDropSuspected,false);assert.equal(report.verdict.status,'clean');
 }
 assert.equal(buildTurnAudit([inbound,event('agent.reply',10,{text:'private',isSilent:true})]).verdict.status,'clean');
 const reply=event('agent.reply',10,{text:'visible reply'});
 assert.equal(buildTurnAudit([inbound,reply]).outbound.silentDropSuspected,true);
 const delivery=event('qq.delivery_state',11,{status:'failed',ledgerId:'attempt'}, {},'channel-delivery');
 const failed=buildTurnAudit([inbound,reply,delivery]);assert.equal(failed.verdict.status,'failed');
 assert.equal(failed.outbound.count,0);assert.equal(failed.outbound.items.length,1);assert.equal(failed.outbound.silentDropSuspected,false);
});
test('message, session, peer and time selectors retain linked events without absorbing another turn',()=>{
 const values=[event('agent.inbound',0,{text:'first'}),event('agent.reply',10,{text:'NO_REPLY'}),
  event('agent.inbound',100,{text:'second'},{qqMessageId:'102',runId:'second-run'}),
  event('agent.model_error',110,{stopReason:'error'},{qqMessageId:'102',runId:'second-run'})];
 const report=buildTurnAudit(values,{messageId:'101',sessionKey:KEY,peer:PEER,from:T0-1,to:T0+1000});
 assert.equal(report.inbound.count,1);assert.deepEqual(report.verdict,{status:'clean',reasons:[]});
 assert.equal(buildTurnAudit(values,{messageId:'102'}).verdict.status,'failed');
 assert.equal(buildTurnAudit(values,{from:T0+100,to:T0+120}).inbound.count,1);
 assert.equal(buildTurnAudit(values,{sessionKey:'unrelated'}).inbound.count,0);
 assert.equal(buildTurnAudit(values,{peer:'900003'}).inbound.count,0);
});
test('pending tools, unpaired access denials, aborted turns and backend errors affect the verdict',()=>{
 assert.equal(buildTurnAudit([event('agent.tool_call',0,{tool:'browser'},{toolCallId:'pending'})]).verdict.status,'warn');
 const denied=buildTurnAudit([event('access.tool',0,{tool:'exec',decision:'deny',code:'host_denied'}, {},'access-control')]);
 assert.equal(denied.accessDenials.length,1);assert.equal(denied.verdict.status,'failed');
 for(const kind of ['agent.turn_aborted','agent.prompt_error','agent.model_error','qq.inbound_failed']){
  const report=buildTurnAudit([event(kind,0)]);assert.equal(report.verdict.status,'failed');assert.equal(report.errors.length,1);
  if(kind==='agent.turn_aborted')assert.equal(report.inbound.aborted,true);
 }
});
test('known catalog warnings stay folded upstream and turn-audit CLI flags are exclusive',async t=>{
 const f=fixture(t),known=event('openclaw.log',0,{level:'WARN',message:'remote model catalog refresh failed; next check in 6 hours, or run openclaw models refresh'}, {},'openclaw-runtime');
 const report=renderQuery([known],{...f.options,turnAudit:true}).json;
 assert.equal(report.hiddenKnown,1);assert.equal(report.warnings.length,0);assert.equal(report.verdict.status,'clean');
 assert.equal(renderQuery([known],{...f.options,turnAudit:true,showKnown:true}).json.verdict.status,'warn');
 for(const flag of ['--turns','--errors','--audit','--stats','--overview','--tree'])assert.throws(()=>runCli(['--turn-audit',flag]),/只能选择一个查询视图/u);
 assert.throws(()=>runCli(['--turn-audit','--snapshot','memory']),/只能选择一个查询视图/u);
 assert.throws(()=>runCli(['--turn-audit','--format','table']),/event view/u);
 assert.match((await execute([cli,'--help'])).stdout,/--turn-audit/u);
 assert.match((await execute([cli,'--runtime-root',f.root,'--snowluma-root',f.root,'--turn-audit','--from',iso(-1),'--to',iso(1000)])).stdout,/回合体检 clean/u);
});
test('debounced SnowLuma inbound (6s) and qq.inbound_dispatched without SnowLuma both correlate the full turn',()=>{
 const make=(source,kind,offsetMs,data={},correlation={})=>({schemaVersion:1,at:iso(offsetMs),epochMs:T0+offsetMs,source,kind,
  correlation:{sessionKey:KEY,...correlation},data,sourceRef:{path:'/tmp/s',line:1}});
 const snowEvents=[
  make('snowluma','qq.inbound',0,{text:'截两张图'},{qqMessageId:'debounced-1'}),
  make('openclaw-session','agent.inbound',6000,{text:'截两张图'}),
  make('openclaw-session','agent.tool_call',6500,{tool:'browser',browserAction:'open'},{toolCallId:'tc-deb'}),
  make('openclaw-session','agent.reply',7000,{text:'好'}),
 ];
 attachTurnCorrelation(snowEvents);
 assert.equal(snowEvents[1].correlation.qqMessageId,'debounced-1');
 assert.equal(snowEvents[2].correlation.qqMessageId,'debounced-1');
 assert.equal(snowEvents[3].correlation.qqMessageId,'debounced-1');

 const dispatchedEvents=[
  make('trace-events','qq.inbound_dispatched',0,{messageIds:['sim-1'],batched:false},{qqMessageId:'sim-1'}),
  make('openclaw-session','agent.inbound',120,{text:'无 snowluma 模拟消息'}),
  make('openclaw-session','agent.tool_call',300,{tool:'browser',browserAction:'screenshot'},{toolCallId:'tc-sim'}),
  make('openclaw-session','agent.reply',500,{text:'完成'}),
 ];
 attachTurnCorrelation(dispatchedEvents);
 assert.equal(dispatchedEvents[1].correlation.qqMessageId,'sim-1');
 assert.equal(dispatchedEvents[2].correlation.qqMessageId,'sim-1');
 assert.equal(dispatchedEvents[3].correlation.qqMessageId,'sim-1');
});
test('async sessions_spawn infers completion or failure from child session events when task_runs is absent',()=>{
 const childKey='agent:main:subagent:child-1';
 const base=[
  event('qq.inbound',0,{text:'delegate'},{qqMessageId:'105'}),
  event('agent.inbound',100,{text:'delegate'},{qqMessageId:'105'}),
  event('agent.tool_call',200,{tool:'sessions_spawn',declaredTool:'dispatch_action',spawnAgentId:'main'},{qqMessageId:'105',toolCallId:'sp-1',childSessionKey:childKey}),
  event('agent.tool_result',400,{tool:'sessions_spawn',summary:{status:'accepted'}},{qqMessageId:'105',toolCallId:'sp-1',childSessionKey:childKey}),
  event('qq.delivery_state',500,{status:'sent',ledgerId:'in:1:1:105:0:0'},{qqMessageId:'20005'},'channel-delivery'),
 ];
 assert.equal(buildTurnAudit(base,{messageId:'105'}).subagents[0].status,'accepted');
 assert.ok(buildTurnAudit(base,{messageId:'105'}).verdict.reasons.includes('subagent_not_succeeded'));

 const completed=[...base,
  event('agent.inbound',1000,{text:'child task'},{sessionKey:childKey}),
  event('agent.reply',4500,{text:'child done'},{sessionKey:childKey}),
 ];
 const okReport=buildTurnAudit(completed,{messageId:'105'});
 assert.equal(okReport.subagents[0].status,'completed');
 assert.equal(okReport.subagents[0].durationMs,3500);
 assert.deepEqual(okReport.verdict,{status:'clean',reasons:[]});

 const aborted=[...base,
  event('agent.inbound',1000,{text:'child task'},{sessionKey:childKey}),
  event('agent.turn_aborted',2000,{},{sessionKey:childKey}),
 ];
 const failReport=buildTurnAudit(aborted,{messageId:'105'});
 assert.equal(failReport.subagents[0].status,'failed');
 assert.equal(failReport.verdict.status,'failed');
 assert.ok(failReport.verdict.reasons.includes('subagent_not_succeeded'));
});

test('model attempts list every assistant model call in order, expose the fallback and never carry error text',async()=>{
 const {formatTurnAudit}=await import('../../packages/log-query/turn-audit.js');
 const values=[event('agent.inbound',0,{text:'fixture request'}),
  event('agent.model_usage',5,{provider:'cortex-high',model:'gpt-6.1-sol',stopReason:'error',usage:{},usageAvailable:false}),
  event('agent.model_error',5,{provider:'cortex-high',model:'gpt-6.1-sol',stopReason:'error',error:'PRIVATE fetch failed detail'}),
  event('agent.model_usage',7,{provider:'openclaw',model:'automation-result',stopReason:'stop',usage:{},usageAvailable:false}),
  event('agent.model_usage',9,{provider:'volc-ark',model:'deepseek-v4-1-flash-economy-261017',stopReason:'stop',usage:{output:5},usageAvailable:true}),
  event('agent.reply',10,{text:'visible reply'})];
 const report=buildTurnAudit(values);
 assert.deepEqual(report.modelAttempts.map(item=>[item.provider,item.model,item.stopReason,item.outcome]),
  [['cortex-high','gpt-6.1-sol','error','error'],['volc-ark','deepseek-v4-1-flash-economy-261017','stop','ok']]);
 assert(!JSON.stringify(report.modelAttempts).includes('PRIVATE'));
 const line=formatTurnAudit(report).find(text=>text.startsWith('模型尝试 '));
 assert.equal(line,'模型尝试 2：cortex-high/gpt-6.1-sol error → volc-ark/deepseek-v4-1-flash-economy-261017 stop');
 assert.deepEqual(buildTurnAudit([event('agent.inbound',0,{text:'x'})]).modelAttempts,[]);
});

test('a model error recovered by a later attempt warns as model_fallback; unrecovered or other errors still fail; repeats collapse in the summary',()=>{
 const primary=n=>[event('agent.model_usage',n,{provider:'cortex-high',model:'gpt-6.1-sol',stopReason:'error'}),
  event('agent.model_error',n,{provider:'cortex-high',model:'gpt-6.1-sol',stopReason:'error'})];
 const fallback=n=>event('agent.model_usage',n,{provider:'volc-ark',model:'deepseek-v4-1-flash-economy-261017',stopReason:'stop'});
 const delivered=event('qq.delivery_state',100,{status:'sent',ledgerId:'in:1:1:101:0:0'},{},'channel-delivery');
 const base=[event('agent.inbound',0,{text:'fixture request'}),...[1,2,3,4,5,6,7,8].flatMap(primary)];
 const recovered=buildTurnAudit([...base,fallback(9),event('agent.reply',10,{text:'visible reply'}),delivered]);
 assert.deepEqual(recovered.verdict,{status:'warn',reasons:['model_fallback']});
 assert.equal(recovered.errors.length,8);assert.equal(recovered.modelAttempts.length,9);
 assert.equal(formatTurnAudit(recovered).find(text=>text.startsWith('模型尝试 ')),
  '模型尝试 9：cortex-high/gpt-6.1-sol error ×8 → volc-ark/deepseek-v4-1-flash-economy-261017 stop');
 const unrecovered=buildTurnAudit(base);
 assert.equal(unrecovered.verdict.status,'failed');assert(unrecovered.verdict.reasons.includes('errors'));
 assert(!unrecovered.verdict.reasons.includes('model_fallback'));
 const prompt=buildTurnAudit([...base,event('agent.prompt_error',9,{}),fallback(10),delivered]);
 assert.equal(prompt.verdict.status,'failed');assert(prompt.verdict.reasons.includes('errors'));
 const tool=buildTurnAudit([...base,fallback(9),delivered,
  event('agent.tool_call',11,{tool:'browser'},{toolCallId:'t1'}),event('agent.tool_result',12,{tool:'browser',isError:true},{toolCallId:'t1'})]);
 assert(tool.errors.some(item=>item.type==='tool_error'),'fixture tool result must register as a tool error');
 assert.equal(tool.verdict.status,'failed');assert(tool.verdict.reasons.includes('errors'));assert(tool.verdict.reasons.includes('model_fallback'));
});
