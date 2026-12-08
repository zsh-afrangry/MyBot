// Offline session contracts: synthetic runtime, no model, production state or QQ.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAssistantComposer,periodicSessionKey} from '../../packages/response-core/index.js';
import {OWNER} from '../access-control/fixtures.mjs';

const request = Object.freeze({subjectId:OWNER,agentId:'main',sessionKey:`agent:main:kurumi-qq:direct:${OWNER}`,accountId:'default',to:'user:'+OWNER});
const input = {request,sourceTool:'future_periodic_task',facts:{count:2},instructions:'只生成本轮自然开场。'};
const storePath = '/fixture/sessions.json';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

function fixture({readEntry = () => ({sessionId:'main-session'}),config = {agents:{defaults:{model:'configured/primary'}}},ready = Promise.resolve()} = {}) {
  const admissions = [], reads = [], runs = [], transcripts = new Map([['main-session',['合成真实对话']]]);
  const admittedSignal = new AbortController().signal;
  let admitted = false;
  const runtime = {agent:{
    session:{
      resolveStorePath(store,options) {assert.equal(options.agentId,'main');return storePath;},
      async runWithWorkAdmission(options,run) {
        admissions.push(options);
        await ready;
        admitted = true;
        try {return await run(admittedSignal);} finally {admitted = false;}
      },
      async getSessionEntryAsync(options) {
        assert.equal(admitted,true,'session reads occur under foreground admission');
        reads.push(options);
        return readEntry();
      },
    },
    resolveAgentWorkspaceDir(cfg,id) {assert.equal(cfg,config);return '/fixture/workspace/'+id;},
    resolveAgentDir(cfg,id) {assert.equal(cfg,config);return '/fixture/agents/'+id;},
    async runEmbeddedAgent(args) {
      assert.equal(admitted,true,'model execution remains inside foreground admission');
      assert.equal(args.abortSignal,admittedSignal);
      runs.push(args);
      const history = transcripts.get(args.sessionId) ?? [];
      history.push({sessionKey:args.sessionKey,prompt:args.transcriptPrompt});
      transcripts.set(args.sessionId,history);
      return {payloads:[{text:'本轮自然开场。'}]};
    },
  }};
  return {compose:createAssistantComposer({runtime,config:()=>config}),admissions,reads,runs,transcripts};
}

test('periodic namespace is scoped by agent and subject and rejects empty identifiers',() => {
  assert.equal(periodicSessionKey('main',OWNER),`agent:main:kurumi-periodic:${OWNER}`);
  assert.equal(periodicSessionKey('other-agent','other-subject'),'agent:other-agent:kurumi-periodic:other-subject');
  for (const invalid of [undefined,null,'',' \t\n',0,{},[]]) {
    assert.throws(() => periodicSessionKey(invalid,OWNER),{code:'assistant_notice_invalid_periodic_session'});
    assert.throws(() => periodicSessionKey('main',invalid),{code:'assistant_notice_invalid_periodic_session'});
  }
});

test('four periodic runs admit on main but write only fresh isolated transcripts with main model selection',async t => {
  for (const scenario of [
    {name:'qualified main override',entry:{sessionId:'main-session',modelOverride:'override/chosen/model',providerOverride:'ignored'},provider:'override',model:'chosen/model'},
    {name:'separate provider/model overrides',entry:{sessionId:'main-session',modelOverride:'chosen',providerOverride:'override'},provider:'override',model:'chosen'},
    {name:'override without a main session ID',entry:{modelOverride:'override/chosen'},provider:'override',model:'chosen'},
    {name:'missing main entry with agent primary',config:{agents:{entries:{main:{model:{primary:'agent/primary'}}},defaults:{model:'default/fallback'}}},provider:'agent',model:'primary'},
    {name:'missing main entry with default string',provider:'configured',model:'primary'},
    {name:'missing main entry with default primary',config:{agents:{defaults:{model:{primary:'default/primary'}}}},provider:'default',model:'primary'},
  ]) await t.test(scenario.name,async () => {
    const entry = scenario.entry && Object.freeze(scenario.entry);
    const f = fixture({readEntry:()=>entry,config:scenario.config});
    const originalHistory = structuredClone(f.transcripts.get('main-session'));
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await f.compose({...input,deliveryKind:'periodic'}));
    assert.equal(f.admissions.length,4);assert.equal(f.reads.length,4);assert.equal(f.runs.length,4);
    assert.equal(new Set(results.map(result=>result.sessionId)).size,4);
    assert.equal(new Set(results.map(result=>result.runId)).size,4);
    assert.deepEqual(f.transcripts.get('main-session'),originalHistory,'interactive history is unchanged');
    for (const [i,run] of f.runs.entries()) {
      assert.equal(f.admissions[i].storePath,storePath);assert.equal(f.admissions[i].sessionKey,request.sessionKey);
      assert(f.admissions[i].signal instanceof AbortSignal);
      assert.deepEqual(f.reads[i],{storePath,sessionKey:request.sessionKey,readConsistency:'latest'});
      assert.equal(run.sessionKey,`agent:main:kurumi-periodic:${OWNER}`);assert.notEqual(run.sessionKey,request.sessionKey);
      assert.equal(run.sessionPersistence,'detached');assert.equal(run.disableTrajectory,true);
      assert.match(run.sessionId,uuid);assert.notEqual(run.sessionId,entry?.sessionId);
      assert.equal(run.sessionId,results[i].sessionId);assert.equal(run.runId,results[i].runId);
      assert.equal(f.transcripts.get(run.sessionId).length,1,'each periodic session contains only its own run');
      assert.deepEqual(run.inputProvenance,{kind:'periodic_broadcast',sourceTool:input.sourceTool});
      assert.equal(run.provider,scenario.provider);assert.equal(run.model,scenario.model);
      assert.equal(run.agentId,'main');assert.equal(run.workspaceDir,'/fixture/workspace/main');assert.equal(run.agentDir,'/fixture/agents/main');
      assert.equal(run.messageChannel,'kurumi-qq');assert.equal(run.messageTo,request.to);assert.equal(run.agentAccountId,request.accountId);
      assert.equal(run.disableTools,true);assert.deepEqual(run.toolsAllow,[]);assert.deepEqual(run.toolExecutionAllow,[]);
      assert.equal(run.disableMessageTool,true);assert.equal(run.disableToolSearch,true);assert.equal(run.codeModeOverride,false);
      assert.deepEqual(run.config.tools.allow,[]);assert.deepEqual(run.config.tools.deny,['*']);
      assert.deepEqual(run.config.agents.entries.main.tools,{allow:[],deny:['*']});
      assert.equal(run.prompt,run.transcriptPrompt);assert(run.prompt.includes(input.instructions));
      assert.equal(results[i].text,'本轮自然开场。');
    }
  });
});

test('a periodic model run waits for main foreground admission before reading or writing a session',async () => {
  let release;
  const ready = new Promise(resolve=>{release=resolve;});
  const f = fixture({ready});
  const pending = f.compose({...input,deliveryKind:'periodic'});
  assert.equal(f.admissions.length,1);assert.equal(f.admissions[0].sessionKey,request.sessionKey);
  assert.equal(f.reads.length,0);assert.equal(f.runs.length,0);
  release();
  await pending;
  assert.equal(f.runs.length,1);assert.notEqual(f.runs[0].sessionKey,request.sessionKey);
});

test('periodic runs still honor caller cancellation and permission revocation at admission',async t => {
  for (const kind of ['cancel','revoke']) await t.test(kind,async () => {
    let release,allowed = true;
    const controller = new AbortController(),failure = Error(kind);
    const f = fixture({ready:new Promise(resolve=>{release=resolve;})});
    const pending = f.compose({...input,deliveryKind:'periodic',signal:controller.signal,check:()=>{if(!allowed)throw failure;}});
    if (kind === 'cancel') {controller.abort(failure);assert.equal(f.admissions[0].signal.aborted,true);}
    else allowed = false;
    release();
    await assert.rejects(pending,error=>error.code==='assistant_notice_run_failed' && error.cause===failure);
    assert.equal(f.reads.length,0);assert.equal(f.runs.length,0);
  });
});

test('unknown delivery kinds are rejected before admission or model execution',async () => {
  const f = fixture();
  for (const deliveryKind of ['',null,'scheduled','PERIODIC',false,{},[]]) {
    await assert.rejects(f.compose({...input,deliveryKind}),{code:'assistant_notice_invalid_delivery_kind'});
  }
  assert.equal(f.admissions.length,0);assert.equal(f.reads.length,0);assert.equal(f.runs.length,0);
});

test('omitted and explicit interactive delivery retain the main session and internal provenance',async () => {
  const f = fixture({readEntry:()=>({sessionId:'main-session',modelOverride:'interactive/chosen'})});
  for (const mode of [{},{deliveryKind:'interactive'}]) {
    const result = await f.compose({...input,...mode});
    const run = f.runs.at(-1);
    assert.equal(run.sessionKey,request.sessionKey);assert.equal(run.sessionId,'main-session');
    assert.equal(result.sessionId,'main-session');assert.equal(run.provider,'interactive');assert.equal(run.model,'chosen');
    assert.deepEqual(run.inputProvenance,{kind:'internal_system',sourceTool:input.sourceTool});
    assert.equal(run.messageTo,request.to);assert.equal(run.agentAccountId,request.accountId);
  }
  assert.equal(f.admissions.length,2);
  assert(f.admissions.every(options=>options.sessionKey===request.sessionKey));
  assert.equal(f.transcripts.get('main-session').length,3);
});

test('interactive delivery still fails if the main session is missing',async () => {
  const f = fixture({readEntry:()=>undefined});
  for (const mode of [{},{deliveryKind:'interactive'}]) {
    await assert.rejects(f.compose({...input,...mode}),{code:'assistant_notice_session_missing'});
  }
  assert.equal(f.runs.length,0);
});

function chainFixture({config, outcomes}) {
  const runs = [];
  const runtime = {agent:{
    session:{
      resolveStorePath:() => storePath,
      async runWithWorkAdmission(options,run) {return run(new AbortController().signal);},
      async getSessionEntryAsync() {return {sessionId:'main-session'};},
    },
    resolveAgentWorkspaceDir:(cfg,id) => '/fixture/workspace/'+id,
    resolveAgentDir:(cfg,id) => '/fixture/agents/'+id,
    async runEmbeddedAgent(args) {
      runs.push(args);
      const outcome = outcomes[runs.length-1];
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  }};
  return {compose:createAssistantComposer({runtime,config:()=>config}),runs};
}
const chainConfig = {agents:{entries:{main:{model:{primary:'cortex-high/gpt',fallbacks:['volc-ark/flash','cortex/gpt','cortex-high/gpt']}}}}};
const reset = () => Object.assign(Error('fetch failed'),{cause:{code:'ECONNRESET'}});
const refOf = run => run.provider+'/'+run.model;

test('periodic notices fall back through the agent chain with pinned single-model attempts inside one budget',async () => {
  const f = chainFixture({config:chainConfig,outcomes:[reset(),{payloads:[{text:'方舟开场。'}]}]});
  const result = await f.compose({...input,deliveryKind:'periodic'});
  assert.equal(result.text,'方舟开场。');
  assert.deepEqual(f.runs.map(refOf),['cortex-high/gpt','volc-ark/flash']);
  assert(f.runs[0].timeoutMs > 0 && f.runs[0].timeoutMs <= 30000);
  assert(f.runs[1].timeoutMs > 0 && f.runs[1].timeoutMs <= 55000);
  for (const run of f.runs) {
    assert.deepEqual(run.config.agents.entries.main.model,{primary:refOf(run),fallbacks:[]});
    assert.deepEqual(run.config.agents.defaults.model,{primary:refOf(run),fallbacks:[]});
    assert.equal(run.sessionPersistence,'detached');
    assert.deepEqual(run.config.agents.entries.main.tools,{allow:[],deny:['*']});
  }
  assert.equal(f.runs[0].sessionId,f.runs[1].sessionId);
});

test('periodic empty replies move down the chain; duplicates are skipped and exhaustion fails closed',async () => {
  const empty = chainFixture({config:chainConfig,outcomes:[{payloads:[]},{payloads:[{text:'第二个模型的开场。'}]}]});
  assert.equal((await empty.compose({...input,deliveryKind:'periodic'})).text,'第二个模型的开场。');
  assert.equal(empty.runs.length,2);
  const exhausted = chainFixture({config:chainConfig,outcomes:[reset(),reset(),reset(),reset()]});
  await assert.rejects(exhausted.compose({...input,deliveryKind:'periodic'}),{code:'assistant_notice_run_failed'});
  assert.deepEqual(exhausted.runs.map(refOf),['cortex-high/gpt','volc-ark/flash','cortex/gpt']);
});

test('interactive notices keep one model and the original timeout; authorization loss stops the periodic chain',async () => {
  const interactive = chainFixture({config:chainConfig,outcomes:[reset(),{payloads:[{text:'不应使用'}]}]});
  await assert.rejects(interactive.compose({...input,deliveryKind:'interactive'}),{code:'assistant_notice_run_failed'});
  assert.equal(interactive.runs.length,1); assert.equal(interactive.runs[0].timeoutMs,45000);
  assert.equal(interactive.runs[0].config.agents.entries.main.model,chainConfig.agents.entries.main.model);
  const revoked = chainFixture({config:chainConfig,outcomes:[reset(),{payloads:[{text:'不应使用'}]}]});
  const check = () => {if (revoked.runs.length >= 1) throw Object.assign(Error('revoked'),{code:'access_revoked'});};
  await assert.rejects(revoked.compose({...input,deliveryKind:'periodic',check}),{code:'assistant_notice_run_failed'});
  assert.equal(revoked.runs.length,1);
});
