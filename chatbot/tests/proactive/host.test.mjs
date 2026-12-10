// Fake embedded agents exercise model selection/failover only. No API or host sessions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHostAdapter} from '../../plugins/kurumi-host-control/proactive/host.js';
import {validateSettings} from '../../plugins/kurumi-host-control/proactive/index.js';
const success=usage=>({payloads:[{text:'{"kind":"silent"}'}],meta:{agentMeta:{usage}}});
const settings=()=>({...JSON.parse(fs.readFileSync(new URL('../../../config/proactive.example.json',import.meta.url))),enabled:true});
function fixture(run,options={}) {
  const calls=[],cfg={agents:{entries:{main:{model:{primary:'cortex-high/foreground',fallbacks:['cortex-high/expensive']}}},defaults:{model:'cortex-high/default'}},tools:{}};
  const agent={runEmbeddedAgent:async r=>{calls.push(r);return run(r,calls.length);},resolveAgentWorkspaceDir:()=>'/tmp/workspace',resolveAgentDir:()=>'/tmp/agent'};
  const host=createHostAdapter({api:{runtime:{agent}},getConfig:()=>cfg,timeoutMs:180000,...options});
  return {calls,cfg,model:signal=>host.model({runId:'actual-run',binding:{sessionKey:'agent:main:kurumi-proactive:100001',sessionId:'detached',tools:['kurumi_proactive']},context:{recentMainTurns:[]},signal:signal??new AbortController().signal})};
}
test('background model overrides main, disables inherited fallbacks, stays detached and preserves actual run identity',async()=>{
  const f=fixture(()=>success({input:2,output:3,total:5}),{settings:{model:'cortex/gpt-6.1-sol',fallbackModels:['deepseek/deepseek-flash']}});
  const result=await f.model();assert.equal(result.usage.total,5);assert.deepEqual(result.decision,{kind:'silent'});
  assert.equal(f.calls.length,1);const request=f.calls[0];assert.equal(request.provider,'cortex');assert.equal(request.model,'gpt-6.1-sol');
  assert.equal(request.runId,'actual-run');assert.equal(request.sessionPersistence,'detached');assert.equal(request.disableMessageTool,true);
  assert.deepEqual(request.config.agents.entries.main.model,{primary:'cortex/gpt-6.1-sol',fallbacks:[]});
  assert.equal(f.cfg.agents.entries.main.model.primary,'cortex-high/foreground');assert(request.timeoutMs<=180000);
});
test('host adapter without an explicit model supports main selection; plugin defaults select the dedicated background model',async()=>{
  const f=fixture(()=>success());await f.model();assert.equal(f.calls[0].provider,'cortex-high');assert.equal(f.calls[0].model,'foreground');
  const defaults=settings();assert.equal(defaults.model,'cortex/gpt-6.1-sol');assert.deepEqual(defaults.fallbackModels,['deepseek/deepseek-flash']);
});
test('restricted fallback chain retries in order and aggregates usage from failed results and attempts',async()=>{
  const f=fixture((r,n)=>{
    if(n===1)throw Object.assign(Error('synthetic transport failure'),{usage:{input:7,output:1}});
    if(n===2)return {payloads:[],meta:{error:{code:'synthetic'},agentMeta:{usage:{total:12}}}};
    return success({input:10,output:2});
  },{settings:{model:'cortex/gpt-6.1-sol',fallbackModels:['deepseek/deepseek-flash','local/fixture']}});
  const result=await f.model();assert.deepEqual(f.calls.map(r=>r.provider+'/'+r.model),['cortex/gpt-6.1-sol','deepseek/deepseek-flash','local/fixture']);
  assert.equal(result.usage.total,32);assert(f.calls.every(r=>r.runId==='actual-run'&&r.sessionId==='detached'));
});
test('exhausted fallbacks report aggregate usage, and cancellation never starts a fallback',async()=>{
  const f=fixture(()=>{throw Object.assign(Error('synthetic failure'),{usage:{total:9}});},{settings:{model:'cortex/gpt-6.1-sol'}});
  await assert.rejects(f.model(),e=>e.usage.total===18);assert.equal(f.calls.length,2);
  const controller=new AbortController(),cancelled=fixture(()=>{controller.abort();throw Error('cancelled');},{settings:{model:'cortex/gpt-6.1-sol'}});
  await assert.rejects(cancelled.model(controller.signal),/wake_aborted/);assert.equal(cancelled.calls.length,1);
});
test('fallbackModels forbid cortex-high in both validation and direct host construction',()=>{
  for(const fallbackModels of [['cortex-high/gpt-6.1-sol'],['CoRtEx-HiGh/other'],['deepseek/deepseek-flash','cortex-high/other'],['bad'],['a/b','a/b'],null]) {
    assert.throws(()=>validateSettings({...settings(),fallbackModels}),/invalid_proactive_config/);
    assert.throws(()=>fixture(()=>success(),{settings:{fallbackModels}}),/invalid_proactive_config/);
  }
  for(const model of ['',12,'no-provider','a/b/c'])assert.throws(()=>validateSettings({...settings(),model}),/invalid_proactive_config/);
});
test('timeout default and maximum are 180s and 300s; invalid restraint settings fail validation',()=>{
  const defaults=settings();assert.equal(defaults.timeoutMs,180000);
  assert.equal(validateSettings({...defaults,timeoutMs:300000}).timeoutMs,300000);
  const missing={...defaults};delete missing.timeoutMs;assert.equal(validateSettings(missing),missing);
  assert.throws(()=>validateSettings({...defaults,timeoutMs:300001}),/invalid_proactive_config/);
  assert.throws(()=>validateSettings({...defaults,restraint:{dailyTokenBudget:-1}}),/invalid_restraint_policy/);
  const schema=JSON.parse(fs.readFileSync(new URL('../../plugins/kurumi-host-control/openclaw.plugin.json',import.meta.url))).configSchema.properties.proactive;
  assert.equal(schema.properties.timeoutMs.maximum,300000);assert(schema.properties.reads.items.enum.includes('logs'));
  for(const key of ['model','fallbackModels','restraint'])assert(schema.properties[key]);
});
test('hung primary reserves fallback timeout budget instead of starving failover until wake deadline',async()=>{
  const f=fixture((request,n)=>{
    if(n===1)return new Promise((_,reject)=>{
      request.abortSignal.addEventListener('abort',()=>reject(Error('primary attempt timed out')),{once:true});
    });
    return success({input:5,output:2,total:7});
  },{timeoutMs:300,settings:{model:'cortex/gpt-6.1-sol',fallbackModels:['volc-ark/deepseek-v4-1-flash-economy-261017']}});
  const result=await f.model();
  assert.deepEqual(result.decision,{kind:'silent'});
  assert.equal(result.usage.total,7);
  assert.deepEqual(f.calls.map(r=>r.provider+'/'+r.model),['cortex/gpt-6.1-sol','volc-ark/deepseek-v4-1-flash-economy-261017']);
  assert(f.calls[0].timeoutMs<=200 && f.calls[0].timeoutMs>=100,'primary attempt should reserve ~1/3 budget for fallback');
  assert(f.calls[1].timeoutMs>0 && f.calls[1].timeoutMs<=150,'fallback should receive the remaining budget');
  const single=fixture(()=>success(),{timeoutMs:180000,settings:{model:'cortex/gpt-6.1-sol',fallbackModels:[]}});
  await single.model();
  assert(single.calls[0].timeoutMs>=179000,'single-model run keeps the full wake timeout');
});
