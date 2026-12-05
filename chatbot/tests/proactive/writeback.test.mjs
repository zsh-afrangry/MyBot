import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createDomainAdapters,formatProactiveInjectMessage} from '../../plugins/kurumi-host-control/proactive/adapters.js';
import {Ledger} from '../../packages/qq-delivery/index.js';
import {ownerPolicy} from '../access-control/fixtures.mjs';
import {fixture,owner,scope,mainSessionKey,videoId,deferred} from './fixtures.mjs';

const sourceCard={title:'合成视频',bvid:videoId(1),url:'https://www.bilibili.com/video/'+videoId(1)+'/'};
function adapters(f,options={}) {
  const cfg={gateway:{port:18890},channels:{'kurumi-qq':{enabled:true,ownerId:owner,accessControl:ownerPolicy(owner),
    httpUrl:'http://127.0.0.1:3000',wsUrl:'ws://127.0.0.1:3001',stateDir:f.root+'/channel'}}};
  return {cfg,adapter:createDomainAdapters({getConfig:()=>cfg,ownerId:owner,stateRoot:f.root,env:{},...options})};
}
const modelNotify=(f,text='synthetic notice',card)=>f.model(async request=>{
  assert.equal((await f.notify(request,text,card)).status,'delivered');return {decision:{kind:'done'}};
});
const writebackTrace=f=>f.events.filter(([kind])=>kind==='proactive.writeback').map(([,data])=>data);

test('formatter preserves verbatim text, appends bounded scalar references and rejects unsafe cards',()=>{
  const text='  合成消息\n第二行  \n';assert.equal(formatProactiveInjectMessage(text),text);
  assert.equal(formatProactiveInjectMessage(text,sourceCard),text+'\n\n[来源：title: 合成视频；bvid: '+sourceCard.bvid+'；url: '+sourceCard.url+']');
  assert.equal(formatProactiveInjectMessage(text,{version:2}),text+'\n\n[来源：version: 2]');
  assert.equal(formatProactiveInjectMessage(text,{}),text);
  assert(formatProactiveInjectMessage(text,{title:'t'.repeat(700)}).length<=text.length+810);
  for(const card of [null,{nested:{}},{value:true},{text:'x'.repeat(801)}])assert.throws(()=>formatProactiveInjectMessage(text,card),/invalid_wake_source_card/);
});
test('immediate host chat.inject uses trusted main key/config/credentials, formatted source and injected status',async t=>{
  let adapter;const calls=[],fallback=[];
  const f=fixture(t,{injectMainSession:request=>adapter.injectMainSession(request),fallbackBroadcast:request=>{fallback.push(request);return true;}});
  const created=adapters(f,{env:{OPENCLAW_GATEWAY_TOKEN:'synthetic-env-credential'},callGateway:async(...args)=>{calls.push(args);return {ok:true};}});adapter=created.adapter;
  modelNotify(f,'逐字保留\n第二行',sourceCard);const result=await f.wake();await f.engine.drain();
  assert.equal(calls.length,1);const [method,options,params]=calls[0];
  assert.equal(method,'chat.inject');assert.equal(options.config,created.cfg);assert.equal(options.url,'ws://127.0.0.1:18890');
  assert.equal(options.token,'synthetic-env-credential');assert.equal(options.timeout,'15000');assert.equal(options.json,true);
  assert(calls[0][3].signal instanceof AbortSignal);assert.equal(calls[0][3].deviceIdentity,null);assert.equal(calls[0][3].sharedStateMode,'read-only');
  assert.deepEqual(params,{sessionKey:mainSessionKey,message:formatProactiveInjectMessage('逐字保留\n第二行',sourceCard),label:'kurumi-proactive'});
  assert.equal(result.messages[0].status,'delivered');assert.equal(result.messages[0].writeback_status,'injected');assert.equal(f.sends(),1);assert.equal(fallback.length,0);
  assert.deepEqual(writebackTrace(f),[{key:result.messages[0].message_key,status:'injected',attempts:1}]);
  assert(!JSON.stringify(f.events).includes('逐字保留'));assert(!JSON.stringify(f.events).includes('synthetic-env-credential'));
});
test('gateway adapter reads runtime-env only in its isolated root and rejects foreign routes/revoked permission/abort',async t=>{
  const f=fixture(t),calls=[],{cfg,adapter}=adapters(f,{callGateway:async(...args)=>{calls.push(args);return {};}});
  fs.writeFileSync(f.root+'/runtime-env.json',JSON.stringify({OPENCLAW_GATEWAY_TOKEN:'synthetic-file-credential'}),{mode:0o600});
  await adapter.injectMainSession({sessionKey:mainSessionKey,text:'text'});assert.equal(calls[0][1].token,'synthetic-file-credential');
  await assert.rejects(adapter.injectMainSession({sessionKey:'agent:main:kurumi-qq:direct:100002',text:'text'}),/invalid_wake_route/);
  const controller=new AbortController();controller.abort();await assert.rejects(adapter.injectMainSession({sessionKey:mainSessionKey,text:'text',signal:controller.signal}));
  cfg.channels['kurumi-qq'].accessControl.subjects[0].permissions['proactive.notify']=false;
  await assert.rejects(adapter.injectMainSession({sessionKey:mainSessionKey,text:'text'}),/capability_not_allowed/);assert.equal(calls.length,1);
});
test('busy immediate attempt retries after normal wake completion, succeeding on third retry without QQ resend',async t=>{
  const calls=[],fallback=[];
  const f=fixture(t,{writeBackRetryDelaysMs:[10,20,30],injectMainSession:async request=>{
    calls.push(request);if(calls.length<4)throw Error('synthetic main session busy');return {ok:true};
  },fallbackBroadcast:request=>{fallback.push(request);return true;}});
  modelNotify(f);const result=await f.wake();assert.equal(result.status,'completed');assert.equal(result.messages[0].status,'delivered');
  assert.equal(calls.length,1);await f.engine.drain();assert.equal(calls.length,4);assert.equal(fallback.length,0);assert.equal(f.sends(),1);
  assert(calls.every(request=>request.sessionKey===mainSessionKey&&request.messageId==='synthetic-qq-1'&&request.key===result.messages[0].message_key));
  assert.equal(f.store.messages(result.runId)[0].writeback_status,'injected');assert.equal(writebackTrace(f)[0].attempts,4);
});
test('exhausted retries persist proactive_fallback in real isolated channel SQLite and retain delivery facts',async t=>{
  let adapter,attempts=0;const fallback=[];
  const f=fixture(t,{writeBackRetryDelaysMs:[10,20,30],injectMainSession:async()=>{attempts++;throw Error('synthetic transient error');},
    fallbackBroadcast:request=>{fallback.push(request);return adapter.fallbackRecordBroadcast(request);}});
  adapter=adapters(f).adapter;modelNotify(f,'消息原文',sourceCard);const result=await f.wake();await f.engine.drain();
  assert.equal(attempts,4);assert.equal(fallback.length,1);assert.equal(f.sends(),1);
  assert.equal(f.store.messages(result.runId)[0].status,'delivered');assert.equal(f.store.messages(result.runId)[0].writeback_status,'fallback');
  const ledger=new Ledger(f.root+'/channel');
  try {
    const rows=ledger.readUnseenBroadcasts(owner);assert.equal(rows.length,1);assert.equal(rows[0].kind,'proactive_fallback');
    assert.equal(rows[0].id,result.messages[0].message_key);assert.equal(rows[0].messageId,'synthetic-qq-1');
    assert.equal(rows[0].text,formatProactiveInjectMessage('消息原文',sourceCard));assert.equal(rows[0].sentAt,f.now());
  } finally {ledger.close();}
  assert.deepEqual(writebackTrace(f),[{key:result.messages[0].message_key,status:'fallback',attempts:4}]);
});
test('false/throwing write-back and fallback never alter delivered status or permit duplicate sends',async t=>{
  let attempts=0,fallbacks=0;
  const f=fixture(t,{writeBackRetryDelaysMs:[10,20,30],injectMainSession:async()=>{attempts++;return false;},fallbackBroadcast:()=>{fallbacks++;throw Error('synthetic storage fault');}});
  f.model(async request=>{
    const first=await f.notify(request);assert.equal(first.status,'delivered');assert.equal((await f.notify(request)).duplicate,true);
    return {decision:{kind:'done'}};
  });const result=await f.wake();await f.engine.drain();
  assert.equal(attempts,4);assert.equal(fallbacks,1);assert.equal(f.sends(),1);
  assert.equal(f.store.messages(result.runId)[0].status,'delivered');assert.equal(f.store.messages(result.runId)[0].writeback_status,'failed');
  assert.equal(writebackTrace(f)[0].status,'failed');assert.equal((await f.wake()).reason,'duplicate');assert.equal(f.sends(),1);
});
test('unknown QQ receipt does not inject or create fallback evidence',async t=>{
  let attempts=0,fallbacks=0;
  const f=fixture(t,{injectMainSession:async()=>{attempts++;},fallbackBroadcast:()=>{fallbacks++;return true;},sendText:async()=>({status:'unknown'})});
  f.model(async request=>{assert.equal((await f.notify(request)).status,'unknown');return {decision:{kind:'done'}};});
  const result=await f.wake();await f.engine.drain();assert.equal(result.messages[0].status,'unknown');assert.equal(result.messages[0].writeback_status,null);
  assert.equal(attempts,0);assert.equal(fallbacks,0);assert.deepEqual(writebackTrace(f),[]);
});
test('stop cancels long backoff and drain settles fallback immediately after a completed wake',async t=>{
  let attempts=0,fallbacks=0;
  const f=fixture(t,{injectMainSession:async()=>{attempts++;throw Error('busy');},fallbackBroadcast:()=>{fallbacks++;return true;}});
  modelNotify(f);const result=await f.wake();const started=performance.now();f.engine.stop();await f.engine.drain();
  assert(performance.now()-started<1000);assert.equal(attempts,1);assert.equal(fallbacks,1);
  assert.equal(f.store.messages(result.runId)[0].writeback_status,'fallback');assert.equal(f.store.messages(result.runId)[0].status,'delivered');
});
test('stop aborts a noncooperative injection and drain includes retry work queued by the in-flight notify',async t=>{
  const requested=deferred();let signal,attempts=0;
  const f=fixture(t,{injectMainSession:request=>{attempts++;signal=request.signal;requested.resolve();return new Promise(()=>{});},fallbackBroadcast:()=>true});
  modelNotify(f);const work=f.wake();await requested.promise;f.engine.stop();await f.engine.drain();const result=await work;
  assert.equal(signal.aborted,true);assert.equal(attempts,1);assert.equal(f.store.messages(result.runId)[0].status,'delivered');
  assert.equal(f.store.messages(result.runId)[0].writeback_status,'fallback');assert.equal(f.sends(),1);
});
test('aborting the active wake stops retries, records fallback and never loses the already-sent receipt',async t=>{
  const controller=new AbortController();let attempts=0;
  const f=fixture(t,{injectMainSession:async()=>{attempts++;throw Error('busy');},fallbackBroadcast:()=>true});
  f.model(async request=>{
    assert.equal((await f.notify(request)).status,'delivered');controller.abort();return {decision:{kind:'done'}};
  });const result=await f.wake('aborted',controller.signal);await f.engine.drain();
  assert.equal(attempts,1);assert.equal(f.store.messages(result.runId)[0].status,'delivered');assert.equal(f.store.messages(result.runId)[0].writeback_status,'fallback');
});
test('external abort after a normal wake cancels its detached retry task',async t=>{
  const controller=new AbortController();let attempts=0;
  const f=fixture(t,{injectMainSession:async()=>{attempts++;throw Error('busy');},fallbackBroadcast:()=>true});
  modelNotify(f);const result=await f.wake('completed',controller.signal);assert.equal(result.status,'completed');
  controller.abort();await f.engine.drain();assert.equal(attempts,1);
  assert.equal(f.store.messages(result.runId)[0].writeback_status,'fallback');
});
test('fallback adapter uses a fixed kind and target; status API rejects nonterminal values',async t=>{
  const f=fixture(t),calls=[],{adapter}=adapters(f,{recordBroadcast:(...args)=>{calls.push(args);return true;}});
  const observation={peer:owner,id:'synthetic-key',messageId:'synthetic-id',text:'正文',sourceCard,sentAt:f.now()};
  assert.equal(adapter.fallbackRecordBroadcast(observation),true);
  assert.deepEqual(calls[0][1],{peer:owner,id:'synthetic-key',kind:'proactive_fallback',messageId:'synthetic-id',text:formatProactiveInjectMessage('正文',sourceCard),sentAt:f.now()});
  assert.equal(adapter.fallbackRecordBroadcast({...observation,peer:'100002'}),false);assert.equal(calls.length,1);
  assert.throws(()=>f.store.recordWritebackStatus('key','pending'),/invalid_writeback_status/);
  assert.equal(f.store.recentDeliveredMessages(scope,0).length,0);
});
