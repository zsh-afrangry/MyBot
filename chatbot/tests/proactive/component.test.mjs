// Composition, RPC and real pause tool with fake host/model ports and temporary wake SQLite.
// No production paths, network, paid models or QQ transport.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createProactiveComponent} from '../../plugins/kurumi-host-control/proactive/index.js';
import {ownerPolicy,context as ownerContext} from '../access-control/fixtures.mjs';
const owner='100001',scope='qq:user:'+owner,key='agent:main:kurumi-qq:direct:'+owner,hour=3600000;
const instant=(clock,date='2026-12-06')=>Date.parse(`${date}T${clock}:00+08:00`);
function fixture(t,{noModelSettings=false,adapterOverrides={},retryDelays,abortOnAdmissionRelease=false}={}) {
  const root=fs.mkdtempSync(os.tmpdir()+'/kurumi-proactive-component-'),settings={...JSON.parse(fs.readFileSync(new URL('../../../config/proactive.example.json',import.meta.url))),enabled:true,notifyEnabled:true,publicSearch:false};
  if(noModelSettings){delete settings.model;delete settings.fallbackModels;delete settings.timeoutMs;}
  const cfg={channels:{'kurumi-qq':{ownerId:owner,accessControl:ownerPolicy(owner)}},agents:{defaults:{model:'cortex-high/default'},entries:{main:{workspace:root,model:'cortex-high/foreground',tools:{alsoAllow:['kurumi_proactive']}}}},
    plugins:{entries:{'kurumi-host-control':{config:{proactive:settings}}}}};
  const hooks=new Map(),rpc=new Map(),jobs=[],entries=new Map(),calls=[],traces=[];let now=instant('10:00'),service,toolFactory,db;
  let runModel=async()=>({payloads:[{text:'{"kind":"silent"}'}],meta:{agentMeta:{usage:{total:20}}}});
  const api={config:cfg,pluginConfig:{proactive:settings},runtime:{agent:{
    resolveAgentWorkspaceDir:()=>root,resolveAgentDir:()=>root,runEmbeddedAgent:async request=>{calls.push(request);return runModel(request);},
    session:{resolveStorePath:()=>root+'/unused-sessions.json',async runWithWorkAdmission(options,work){
      if(!abortOnAdmissionRelease)return work(options.signal);
      const released=new AbortController(),signal=options.signal?AbortSignal.any([options.signal,released.signal]):released.signal;
      try{return await work(signal);}finally{released.abort();}
    },
      upsertSessionEntry:async({sessionKey,entry})=>entries.set(sessionKey,entry),getSessionEntryAsync:async({sessionKey})=>entries.get(sessionKey)}}},
    on(name,callback){if(!hooks.has(name))hooks.set(name,[]);hooks.get(name).push(callback);},registerService:s=>service=s,registerTool:f=>toolFactory=f,
    registerGatewayMethod(name,handler){rpc.set(name,handler);}};
  const adapters={memory:()=>({revision:1,generation:0,facts:[],recentSummaries:[],topicImpressions:[]}),recentMainTurns:()=>[{role:'user',text:'synthetic continuation',at:now}],
    query:async()=>({}),send:async()=>{throw Error('no sends expected');},...adapterOverrides};
  const provider=createProactiveComponent({stateRoot:root,getConfig:()=>cfg,adapters,writeBackRetryDelaysMs:retryDelays,now:()=>now,emit:(...args)=>traces.push(args)}).register(api);
  const clock={version:1,now:()=>now,signal:new AbortController().signal,schedule(job){jobs.push(job);return {async stop(){}};}};
  service.start({scheduler:clock});db=new DatabaseSync(root+'/state/proactive/proactive.sqlite',{readOnly:true});
  t.after(async()=>{await service.stop();db.close();fs.rmSync(root,{recursive:true,force:true});});
  const hook=(name,event,ctx)=>{for(const handler of hooks.get(name)??[])handler(event,ctx);};let seq=0;
  const tool=async(args,ctx=ownerContext({qq:owner,role:'owner'}))=>{
    const callId='call-'+ ++seq,actual={...ctx,runId:ctx.runId??'owner-run',toolCallId:callId};
    hook('before_tool_call',{toolName:'kurumi_proactive',toolCallId:callId},actual);
    const result=await toolFactory.create(ctx).execute(callId,args);
    hook('after_tool_call',{toolName:'kurumi_proactive',toolCallId:callId},actual);return result.details;
  };
  const gateway=async(params,authorized=true)=>{
    let response;await rpc.get('kurumi-proactive.run')({params,hasCurrentClientAuthority:()=>authorized,respond:(...args)=>response=args});return response;
  };
  const inbound=()=>provider.acceptInbound({origin:'onebot',subjectId:owner,agentId:'main',sessionKey:key,messageId:'inbound-'+ ++seq,postType:'message',occurredAt:now});
  const tickUntil=async target=>{while(jobs.at(-1).atMs<=target){now=jobs.at(-1).atMs;await jobs.at(-1).run();}now=target;};
  return {root,cfg,db,calls,traces,jobs,clock,adapters,gateway,tool,inbound,tickUntil,setTime:v=>now=v,advance:v=>now+=v,now:()=>now,
    model:fn=>runModel=fn,control:()=>db.prepare('SELECT * FROM wake_control WHERE scope=?').get(scope)};
}
test('RPC waits for idle, force bypasses only idle wait, and dedicated defaults reach the embedded model',async t=>{
  const f=fixture(t,{noModelSettings:true});f.inbound();
  assert.equal((await f.gateway({eventKey:'too-soon'}))[1].reason,'not_idle_enough');assert.equal(f.calls.length,0);
  const forced=(await f.gateway({eventKey:'forced',force:true}))[1];assert.equal(forced.status,'silent');assert.equal(f.calls.length,1);
  const request=f.calls[0];assert.equal(request.provider,'cortex');assert.equal(request.model,'gpt-6.1-sol');assert(request.timeoutMs<=180000);
  assert.equal(f.db.prepare('SELECT trigger_kind FROM wake_run WHERE run_id=?').get(forced.runId).trigger_kind,'manual');
  assert(request.prompt.includes('synthetic continuation'));
  assert.equal((await f.gateway({eventKey:'bad',force:'yes'}))[0],false);assert.equal((await f.gateway({eventKey:'untrusted',force:true},false))[0],false);
  await f.tool({action:'pause'});assert.equal((await f.gateway({eventKey:'paused',force:true}))[1].reason,'paused');
  await f.tool({action:'resume'});f.setTime(instant('03:00','2026-12-07'));
  assert.equal((await f.gateway({eventKey:'quiet',force:true}))[1].reason,'quiet_hours');assert.equal(f.calls.length,1);
});
test('scheduled opportunities enforce 120m idle once, 8h fallback and the durable trigger kind',async t=>{
  const f=fixture(t);f.inbound();
  await f.tickUntil(instant('11:00'));assert.equal(f.calls.length,0);
  await f.tickUntil(instant('12:00'));assert.equal(f.calls.length,1);
  assert.equal(f.db.prepare('SELECT trigger_kind FROM wake_run').get().trigger_kind,'idle');
  await f.tickUntil(instant('12:30'));assert.equal(f.calls.length,1);
  await f.tickUntil(instant('20:00'));assert.equal(f.calls.length,2);
  assert.deepEqual(f.db.prepare('SELECT trigger_kind FROM wake_run ORDER BY created').all().map(r=>r.trigger_kind),['idle','fallback']);
});
test('operator force still obeys 4 wakes/day and 8M tokens, and caps reset at Shanghai midnight',async t=>{
  const f=fixture(t);f.inbound();
  for(let i=0;i<4;i++)assert.equal((await f.gateway({eventKey:'allowed-'+i,force:true}))[1].status,'silent');
  assert.equal((await f.gateway({eventKey:'wake-cap',force:true}))[1].reason,'daily_wake_limit');assert.equal(f.calls.length,4);
  f.setTime(instant('10:00','2026-12-07'));f.inbound();
  f.model(async()=>({payloads:[{text:'{"kind":"silent"}'}],meta:{agentMeta:{usage:{total:8_000_000}}}}));
  assert.equal((await f.gateway({eventKey:'budget',force:true}))[1].status,'silent');
  assert.equal((await f.gateway({eventKey:'spent',force:true}))[1].reason,'daily_token_budget_exhausted');assert.equal(f.calls.length,5);
});
test('pause tool accepts until=morning/mode/untilMs, auto-resumes at 09:00 and resume clears both columns',async t=>{
  const f=fixture(t);f.setTime(instant('22:00'));
  const morning=instant('09:00','2026-12-07'),paused=await f.tool({action:'pause',until:'morning'});
  assert.equal(paused.paused,1);assert.equal(paused.paused_until,morning);
  f.setTime(morning-1);assert.equal((await f.gateway({eventKey:'before-morning',force:true}))[1].reason,'paused');
  f.setTime(morning);assert.equal((await f.tool({action:'status'})).control.paused,0);assert.equal(f.control().paused_until,null);
  assert.equal((await f.gateway({eventKey:'morning'}))[1].status,'silent');
  assert.equal((await f.tool({action:'pause',mode:'until_morning'})).paused_until,morning+24*hour);
  assert.equal((await f.tool({action:'resume'})).paused_until,null);assert.equal(f.control().paused,0);
  assert.equal((await f.tool({action:'pause',untilMs:morning+hour})).paused_until,morning+hour);
  await f.tool({action:'resume'});assert.equal(f.control().paused_until,null);
  assert.equal((await f.tool({action:'pause',until:'manual'})).paused_until,null);
  for(const args of [{until:'invalid'},{untilMs:morning-1},{until:'morning',untilMs:morning+hour},{mode:'invalid'}])
    assert.equal((await f.tool({action:'pause',...args})).error.code,'invalid_pause');
});
test('force can use the 15m night activity exception but notify still enforces broadcast quiet/buffer gates',async t=>{
  const f=fixture(t);f.setTime(instant('03:00'));f.inbound();
  assert.equal((await f.gateway({eventKey:'night-recent',force:true}))[1].status,'silent');
  f.advance(900001);assert.equal((await f.gateway({eventKey:'night-stale',force:true}))[1].reason,'quiet_hours');
  f.setTime(instant('12:00'));f.model(async request=>{
    const context={agentId:'main',sessionKey:request.sessionKey,sessionId:request.sessionId,runId:request.runId,assertInvocationCurrent(){}};
    assert.deepEqual(await f.tool({action:'notify',reason:'log_anomaly',text:'synthetic'},context),{status:'blocked',reason:'broadcast_buffer'});
    return {payloads:[{text:'{"kind":"silent"}'}]};
  });
  assert.equal((await f.gateway({eventKey:'broadcast',force:true}))[1].status,'silent');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM wake_message').get().n,0);
  assert(f.traces.some(([kind,data])=>kind==='proactive.notify_blocked'&&data.reason==='broadcast_buffer'));
});
test('owner can pause, inspect control and resume even if the memory reader becomes unavailable',async t=>{
  const f=fixture(t);f.adapters.memory=()=>{throw Error('synthetic memory unavailable');};
  assert.equal((await f.tool({action:'pause',until:'morning'})).paused,1);
  assert.equal((await f.tool({action:'status'})).control.paused,1);
  assert.equal((await f.tool({action:'resume'})).paused,0);assert.equal(f.control().paused_until,null);
});
test('component wires Bilibili params and write-back ports; releasing host admissions preserves background retries',async t=>{
  let sends=0,injections=0;const queries=[],finished=Promise.withResolvers();
  const f=fixture(t,{retryDelays:[10,20,30],abortOnAdmissionRelease:true,adapterOverrides:{
    query:async(kind,{params,verify})=>{verify();queries.push({kind,params});return {status:'read',video:{id:params.videoId},evidence:[]};},
    send:async request=>{request.assertCurrent();sends++;return {status:'sent',messageId:'synthetic-qq'};},
    injectMainSession:async request=>{
      request.signal.throwIfAborted();injections++;assert.equal(request.sessionKey,key);
      assert.equal(request.sourceCard.bvid,'BV0000000001');
      if(injections===1)throw Error('synthetic busy');finished.resolve();return {ok:true};
    },fallbackRecordBroadcast:()=>assert.fail('successful retry should not fall back'),
  }});
  f.model(async request=>{
    const context={agentId:'main',sessionKey:request.sessionKey,sessionId:request.sessionId,runId:request.runId,abortSignal:request.abortSignal,assertInvocationCurrent(){}};
    const result=await f.tool({action:'query',kind:'bilibili',params:{mode:'read',videoId:'BV0000000001'}},context);
    assert.equal(result.remainingThisWake,2);
    assert.equal((await f.tool({action:'notify',reason:'topic_impression_match',text:'合成分享',sourceCard:{title:'合成',bvid:'BV0000000001',url:'https://www.bilibili.com/video/BV0000000001/'}},context)).status,'delivered');
    return {payloads:[{text:'{"kind":"done"}'}]};
  });
  const result=(await f.gateway({eventKey:'ports',force:true}))[1];assert.equal(result.status,'completed');
  await finished.promise;
  // The trace is emitted in the same microtask chain after the adapter resolves.
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sends,1);assert.equal(injections,2);assert.deepEqual(queries,[{kind:'bilibili',params:{mode:'read',videoId:'BV0000000001'}}]);
  assert.equal(f.db.prepare('SELECT writeback_status FROM wake_message').get().writeback_status,'injected');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM wake_bilibili_seen').get().n,1);
  assert(f.traces.some(([kind,data])=>kind==='proactive.writeback'&&data.status==='injected'));
});
